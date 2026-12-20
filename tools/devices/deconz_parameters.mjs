// Offline parameter intake from committed deCONZ DDFs:
//   node tools/devices/deconz_parameters.mjs CHECKOUT > deconz-parameters.jsonl
// One line per manufacturer/model pair (keyed like deconz.py by path and
// symbol), listing each config/* resource item with its wire operations.
// A DDF's inline write and parse expressions are JavaScript that deCONZ runs
// in its own engine; this tool runs them in a bare node:vm context with only
// the item and attribute values, to learn the value-to-wire rule by probing,
// exactly as z2m_parameters.mjs does with converters. Script files and
// expressions that read other items are not run and leave the rule unknown.
// Upstream's root LICENSE.txt is BSD-3-Clause, including its notice conditions.
import {execFileSync} from "node:child_process";
import path from "node:path";
import vm from "node:vm";

const [checkout, ...extra] = process.argv.slice(2);
if (!checkout || extra.length) throw new Error("usage: node deconz_parameters.mjs CHECKOUT");
const root = path.resolve(checkout);
const git = (...args) => execFileSync("git", ["-C", root, ...args], {maxBuffer: 1 << 30});
const revision = git("rev-parse", "HEAD^{commit}").toString().trim();

// Committed files only, so a dirty tree cannot borrow the recorded revision.
const files = git("ls-tree", "-r", "--name-only", revision, "devices/").toString().split("\n").filter(f => f.endsWith(".json"));
const documents = new Map();
for (const file of files) {
    try { documents.set(file, JSON.parse(git("show", `${revision}:${file}`).toString())); }
    catch (e) { throw new Error(`${file}: ${e.message}`); }
}

const constants = {};
const generic = new Map();
for (const [file, doc] of documents) {
    if (doc.schema === "constants1.schema.json") {
        for (const group of Object.values(doc)) if (group && typeof group === "object") Object.assign(constants, group);
    } else if (doc.schema === "resourceitem1.schema.json") {
        generic.set(doc.id, {file, doc});
    }
}

const TUYA_DT = {0x10: "bool", 0x18: "bitmap", 0x20: "value", 0x21: "value", 0x23: "value", 0x28: "value",
    0x29: "value", 0x2b: "value", 0x30: "enum", 0x41: "raw", 0x42: "string"};
const NUMERIC = /^(U?Int(8|16|32|64)|Double|Float)$/;
const num = v => typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) ? Number.parseInt(v, 16) : v;

function run(code, item, attr) {
    const Item = {val: item};
    const Attr = {val: attr};
    const context = vm.createContext({Item, Attr, Math, String, Number, Boolean, parseInt, parseFloat});
    const result = vm.runInContext(code, context, {timeout: 50});
    return {Item, Attr, result};
}

function literals(...codes) {
    const out = new Set();
    for (const code of codes) for (const m of (code ?? "").matchAll(/'([^'\\]*)'|"([^"\\]*)"/g)) out.add(m[1] ?? m[2]);
    return [...out];
}

function probes(datatype, range, writeCode, parseCode) {
    if (datatype === "Bool") return [true, false];
    if (NUMERIC.test(datatype ?? "")) {
        if (!Array.isArray(range)) return [0, 1, 2, 7, 100];
        const [min, max] = range.map(Number);
        const points = new Set([min, max]);
        for (const f of [0.25, 0.5, 0.75]) points.add(Math.round(min + (max - min) * f));
        return [...points];
    }
    if (datatype === "String") {
        const values = literals(writeCode, parseCode);
        return values.length ? values : null;
    }
    return null;
}

function itemParameter(item, ddfPath) {
    const base = generic.get(item.name)?.doc ?? {};
    const op = key => item[key] ?? base[key];
    const write = op("write"), parse = op("parse"), read = op("read");
    const datatype = item.datatype ?? base.datatype;
    const range = item.range ?? base.range;
    const param = {name: item.name, datatype, range, access: item.access ?? base.access,
        description: item.description ?? base.description, default: item.default ?? base.default};
    if ("static" in item) { param.static = item.static; return param; }
    const transport = h => {
        if (!h) return null;
        // A DDF names a Tuya datapoint's type by the ZCL data type deCONZ converts it with.
        if (h.fn === "tuya") return {transport: "tuya_dp", dp: num(h.dpid), dp_type: TUYA_DT[num(h.dt)] ?? null};
        if (h.fn === "zcl:attr" || h.fn === undefined && h.cl !== undefined) {
            return {transport: "zcl_attribute", ep: num(h.ep), cluster: num(h.cl), attribute: num(h.at),
                type: num(h.dt), manufacturer_code: num(h.mf) ?? null};
        }
        return {transport: h.fn ?? "unknown"};
    };
    if (read) param.read = transport(read);
    if (!write) return param;
    const address = transport(write);
    if (address.transport !== "zcl_attribute" && address.transport !== "tuya_dp") {
        param.refused = `write by ${address.transport}`;
        return param;
    }
    if (write.script || parse?.script) { param.refused = "script file"; param.write_address = address; return param; }
    const writeCode = write.eval ?? "Item.val";
    const parseCode = parse?.eval ?? "Item.val = Attr.val";
    if (/R\.|ZclFrame|Item\.(?!val)/.test(writeCode)) { param.refused = "write reads other state"; param.write_address = address; return param; }
    const values = probes(datatype, range, writeCode, parseCode);
    if (!values) { param.refused = `cannot probe a ${datatype}`; param.write_address = address; return param; }
    const pairs = [];
    for (const value of values) {
        let wire;
        try {
            const {Attr, result} = run(writeCode, value, undefined);
            wire = Attr.val !== undefined ? Attr.val : result;
        } catch (e) { param.refused = `write threw: ${String(e.message).slice(0, 80)}`; param.write_address = address; return param; }
        if (typeof wire === "boolean") wire = Number(wire);
        if (typeof wire !== "number" || !Number.isFinite(wire)) {
            param.refused = `value ${JSON.stringify(value)} gives no number`; param.write_address = address; return param;
        }
        pairs.push([value, wire]);
    }
    let rule;
    if (NUMERIC.test(datatype)) {
        const [[v0, w0]] = pairs;
        const other = pairs.find(([v]) => v !== v0);
        const scale = other ? (other[1] - w0) / (other[0] - v0) : NaN;
        const offset = w0 - scale * v0;
        if (other && scale !== 0 && pairs.every(([v, w]) => Math.round(scale * v + offset) === w)) {
            rule = {kind: "linear", scale: Number(scale.toPrecision(12)), offset: Number(offset.toPrecision(12))};
        } else {
            // Only the probed points would be known: not a rule for the whole range.
            param.refused = "not linear"; param.write_address = address; return param;
        }
    } else {
        const wires = pairs.map(([, w]) => w);
        if (new Set(wires).size !== wires.length) { param.refused = "two values share one wire value"; param.write_address = address; return param; }
        rule = {kind: "lookup", table: pairs.map(([value, wire]) => ({value, wire}))};
    }
    // Does the item's own parse expression give each value back?
    let report = "verified";
    if (/R\.|ZclFrame/.test(parseCode) || parse?.fn && parse.fn !== write.fn) report = "none";
    else {
        for (const [value, wire] of pairs) {
            try {
                const attr = datatype === "Bool" && address.transport === "tuya_dp" ? Boolean(wire) : wire;
                const {Item, result} = run(parseCode, undefined, attr);
                const back = Item.val !== undefined ? Item.val : result;
                const ok = typeof value === "number" ? Math.abs(Number(back) - value) < 1e-6 : back === value || (typeof value === "boolean" && Boolean(back) === value);
                if (!ok) { report = "mismatch"; break; }
            } catch { report = "error"; break; }
        }
    }
    param.write = {...address, rule, report};
    return param;
}

for (const [file, doc] of [...documents].sort(([a], [b]) => a.localeCompare(b))) {
    if (doc.schema !== "devcap1.schema.json") continue;
    const list = v => Array.isArray(v) ? v : [v];
    const manufacturers = list(doc.manufacturername), models = list(doc.modelid);
    const subdevices = (doc.subdevices ?? []).map(sub => ({
        type: constants[sub.type] ?? sub.type, uuid: sub.uuid,
        parameters: sub.items.filter(i => i.name.startsWith("config/")).map(i => itemParameter(i, file)),
    }));
    for (const [index, pair] of manufacturers.entries()) {
        const manufacturer = constants[pair] ?? pair;
        const model = constants[models[index]] ?? models[index];
        process.stdout.write(JSON.stringify({source: "deconz", revision, path: file, symbol: `${doc.uuid}[${index}]`,
            manufacturer, model, requires_review: Boolean(doc.matchexpr) || String(manufacturer).startsWith("$"),
            subdevices}) + "\n");
    }
}
