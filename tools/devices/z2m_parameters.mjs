// Offline parameter intake. Learns how every settable or readable value of
// every zigbee-herdsman-converters definition reaches the device, by running
// the definition's own converters against a recording stand-in device:
//   node tools/devices/z2m_parameters.mjs BUILT_CHECKOUT > z2m-parameters.jsonl
// Build the checkout as for z2m.mjs. This loads trusted upstream JavaScript;
// run it in a build sandbox with no network, credentials, serial port or broker.
// Nothing is sent anywhere: the stand-in endpoints only record calls.
//
// One line per definition, keyed like z2m.mjs by path and symbol. Each
// parameter carries its exposed shape and, when the probes prove it, a wire
// rule: where it is written and read (ZCL attribute, ZCL command or Tuya
// datapoint) and how a value maps to the wire (linear scale and offset, or a
// lookup table). A rule is kept only if every probe agrees with it and the
// definition's own report converter turns the wire value back into the probed
// value. Anything else is recorded with the reason it was refused.
// Generated data retains the upstream MIT notice on redistribution.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readdirSync} from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";

const [checkout, ...extra] = process.argv.slice(2);
if (!checkout || extra.length) throw new Error("usage: node z2m_parameters.mjs BUILT_CHECKOUT");
const root = path.resolve(checkout);
const require = createRequire(path.join(root, "package.json"));
const git = (...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8"}).trim();
const revision = git("rev-parse", "HEAD");
assert.equal(git("status", "--porcelain", "--", "src", "package.json", "pnpm-lock.yaml"), "",
    "modified upstream sources cannot be attributed to the recorded revision");
assert.equal(require("./package.json").name, "zigbee-herdsman-converters");

const {prepareDefinition} = require("./dist/index.js");
const tuya = require("./dist/lib/tuya.js");
const {Zcl} = require("zigbee-herdsman");

// Converters may pause between steps. Nothing here talks to a radio, so a
// pause only delays the probe: run timers at once.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
globalThis.setInterval = () => ({unref() {}, ref() {}, [Symbol.toPrimitive]: () => 0});
// Upstream log lines go to stderr; stdout carries only the records.
for (const level of ["log", "info", "debug", "warn"]) console[level] = (...a) => console.error(...a);
// A converter's stray failure must not end the whole intake.
process.on("unhandledRejection", () => {});
process.on("uncaughtException", e => process.stderr.write(`uncaught: ${e?.message ?? e}\n`));

const ACCESS_SET = 2, ACCESS_GET = 4;
const TUYA_TYPES = {0: "raw", 1: "bool", 2: "value", 3: "string", 4: "enum", 5: "bitmap"};

// Stand-ins. Class names matter: converters test constructor names.
class Endpoint {
    constructor(device, ID) {
        this.ID = ID;
        this._device = device;
        this.deviceIeeeAddress = device.ieeeAddr;
        this.clusters = {};
        this.inputClusters = [];
        this.outputClusters = [];
        this.binds = [];
        this.configuredReportings = [];
        this.meta = {};
    }
    getDevice() { return this._device; }
    supportsInputCluster() { return true; }
    supportsOutputCluster() { return true; }
    getClusterAttributeValue() { return undefined; }
    saveClusterAttributeKeyValue() {}
    save() {}
    async write(cluster, payload, options = {}) { this._device.calls.push({op: "write", ep: this.ID, cluster, payload, options}); }
    async read(cluster, attributes, options = {}) { this._device.calls.push({op: "read", ep: this.ID, cluster, attributes, options}); return {}; }
    async command(cluster, command, payload, options = {}) {
        this._device.calls.push({op: "command", ep: this.ID, cluster, command, payload, options});
        return {};
    }
    async bind() {} async unbind() {} async configureReporting() {} async writeStructured() {
        this._device.calls.push({op: "structured", ep: this.ID});
    }
    async defaultResponse() {} async readResponse() {} async writeResponse() {}
    addBinding() {} removeFromGroup() {} addToGroup() {}
}
class Device {
    constructor({modelID, manufacturerName, endpoints}) {
        this.ieeeAddr = "0x00124b0000000001";
        this.networkAddress = 0x1234;
        this.modelID = modelID;
        this.manufacturerName = manufacturerName;
        this.type = "Router";
        this.powerSource = "Mains (single phase)";
        this.softwareBuildID = undefined;
        this.dateCode = undefined;
        this.applicationVersion = undefined;
        this.interviewCompleted = true;
        this.meta = {};
        this.customClusters = {};
        this.calls = [];
        this.endpoints = endpoints.map(id => new Endpoint(this, id));
    }
    getEndpoint(id) { return this.endpoints.find(e => e.ID === id); }
    // As zigbee-herdsman's Device: a custom cluster with a standard name extends it.
    addCustomCluster(name, cluster) {
        if (Zcl.Utils.isClusterName(name)) {
            const existing = this.customClusters[name] ?? Zcl.Clusters[name];
            this.customClusters[name] = {name: cluster.name, ID: cluster.ID, manufacturerCode: cluster.manufacturerCode,
                attributes: {...existing.attributes, ...cluster.attributes},
                commands: {...existing.commands, ...cluster.commands},
                commandsResponse: {...existing.commandsResponse, ...cluster.commandsResponse}};
        } else {
            this.customClusters[name] = cluster;
        }
    }
    save() {}
    async removeFromNetwork() {}
}

function namesByObject(groups) {
    const names = new Map();
    for (const [prefix, exports] of Object.entries(groups)) {
        for (const [name, value] of Object.entries(exports)) names.set(value, `${prefix}.${name}`);
    }
    return names;
}
const named = namesByObject({
    tz: require("./dist/converters/toZigbee.js"),
    "tuya.tz": tuya.tz,
    "tuya.valueConverter": tuya.valueConverter,
});

function leaves(exposes, out = []) {
    for (const e of exposes ?? []) {
        // A composite (colour, schedule) is set as a whole, not by its parts.
        if (e.features && e.type !== "composite") leaves(e.features, out);
        else out.push(e);
    }
    return out;
}

function probeValues(expose) {
    if (expose.type === "binary") return [expose.value_on, expose.value_off];
    if (expose.type === "enum") return [...expose.values];
    if (expose.type !== "numeric") return null;
    const min = expose.value_min, max = expose.value_max;
    const step = expose.value_step ?? 1;
    if (min === undefined || max === undefined) {
        // Unbounded: probe plain integers.
        return [0, 1, 2, 7, 100];
    }
    const span = max - min;
    const points = new Set([min, max]);
    for (const f of [0.25, 0.5, 0.75]) {
        const v = min + Math.round((span * f) / step) * step;
        points.add(Number(v.toFixed(6)));
    }
    if (min + step <= max) points.add(Number((min + step).toFixed(6)));
    return [...points].filter(v => v >= min && v <= max);
}

function clusterOf(device, key, manufacturerCode) {
    try {
        return Zcl.Utils.getCluster(key, manufacturerCode, device.customClusters);
    } catch {
        return null;
    }
}

// One recorded call -> a wire address and a wire value.
function wire(device, call) {
    const mfr = call.options?.manufacturerCode;
    if (call.op === "command" && (call.cluster === "manuSpecificTuya" || call.cluster === 0xef00)) {
        const dps = call.payload?.dpValues ?? [];
        if (dps.length !== 1) return {error: `tuya command with ${dps.length} datapoints`};
        const {dp, datatype, data} = dps[0];
        const bytes = [...data];
        let value;
        if (datatype === 2) value = Buffer.from(bytes).readInt32BE(0);
        else if (datatype === 1 || datatype === 4 || datatype === 5) value = bytes.length === 1 ? bytes[0]
            : bytes.reduce((a, b) => a * 256 + b, 0);
        else value = {bytes};
        return {address: {transport: "tuya_dp", ep: call.ep, dp, dp_type: TUYA_TYPES[datatype] ?? datatype,
            command: call.command}, value};
    }
    const cluster = clusterOf(device, call.cluster, mfr);
    if (!cluster) return {error: `unknown cluster ${String(call.cluster)}`};
    if (call.op === "write") {
        const keys = Object.keys(call.payload ?? {});
        if (keys.length !== 1) return {error: `write of ${keys.length} attributes`};
        const raw = call.payload[keys[0]];
        const key = Number.isNaN(Number(keys[0])) ? keys[0] : Number(keys[0]);
        let attr = Zcl.Utils.getClusterAttribute(cluster, key, mfr) ?? Zcl.Utils.getClusterAttribute(cluster, key, undefined);
        let type = attr?.type;
        let value = raw;
        if (raw && typeof raw === "object" && "value" in raw && "type" in raw) { type = raw.type; value = raw.value; }
        if (!attr && !Number.isNaN(Number(keys[0]))) attr = {ID: Number(keys[0]), name: keys[0]};
        if (!attr) return {error: `unknown attribute ${keys[0]} of ${cluster.name}`};
        if (typeof value !== "number" && typeof value !== "boolean") return {error: `non-scalar write to ${cluster.name}.${attr.name}`};
        return {address: {transport: "zcl_attribute", ep: call.ep, cluster: cluster.ID, cluster_name: cluster.name,
            attribute: attr.ID, attribute_name: attr.name, type, manufacturer_code: mfr ?? attr.manufacturerCode ?? null},
            value: typeof value === "boolean" ? Number(value) : value};
    }
    if (call.op === "command") {
        let command;
        try { command = Zcl.Utils.getClusterCommand(cluster, call.command); } catch { return {error: `unknown command ${call.command}`}; }
        // The command is part of the value: on and off are two commands of one setting.
        return {address: {transport: "zcl_command", ep: call.ep, cluster: cluster.ID, cluster_name: cluster.name,
            manufacturer_code: mfr ?? null},
            value: {command: command.ID, command_name: command.name,
                payload: JSON.parse(JSON.stringify(call.payload ?? {}, (_k, v) => typeof v === "bigint" ? v.toString() : v))}};
    }
    if (call.op === "read") {
        const attrs = (call.attributes ?? []).map(a => {
            const attr = typeof a === "object" ? a
                : Zcl.Utils.getClusterAttribute(cluster, a, mfr) ?? Zcl.Utils.getClusterAttribute(cluster, a, undefined);
            return attr ? {attribute: attr.ID, attribute_name: attr.name} : null;
        });
        if (attrs.some(a => !a)) return {error: "unknown attribute in read"};
        return {address: {transport: "zcl_read", ep: call.ep, cluster: cluster.ID, cluster_name: cluster.name,
            attributes: attrs, manufacturer_code: mfr ?? null}};
    }
    return {error: `unsupported ${call.op}`};
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Probed (value, wire) pairs -> a rule, or a reason there is none.
function rule(expose, pairs) {
    if (pairs.every(([, w]) => typeof w === "number") && expose.type === "numeric") {
        const [[v0, w0], ...rest] = pairs;
        const distinct = rest.find(([v]) => v !== v0);
        if (!distinct) return {error: "too few distinct probes"};
        const scale = (distinct[1] - w0) / (distinct[0] - v0);
        const offset = w0 - scale * v0;
        const fits = pairs.every(([v, w]) => Math.abs(Math.round(scale * v + offset) - w) <= 0 || Math.abs(scale * v + offset - w) < 1e-6);
        if (!fits || !Number.isFinite(scale) || scale === 0) return {error: "not linear"};
        return {kind: "linear", scale: Number(scale.toPrecision(12)), offset: Number(offset.toPrecision(12))};
    }
    // A command whose one numeric field carries the value: linear in that field.
    if (expose.type === "numeric" && pairs.every(([, w]) => w?.command !== undefined)) {
        const commands = new Set(pairs.map(([, w]) => w.command));
        if (commands.size !== 1) return {error: "command depends on the value"};
        const fields = Object.keys(pairs[0][1].payload);
        const varying = fields.filter(f => pairs.some(([, w]) => !same(w.payload[f], pairs[0][1].payload[f])));
        if (varying.length !== 1 || pairs.some(([, w]) => typeof w.payload[varying[0]] !== "number")) {
            return {error: `${varying.length} command fields vary`};
        }
        const field = varying[0];
        const inner = rule(expose, pairs.map(([v, w]) => [v, w.payload[field]]));
        if (inner.error) return inner;
        const fixed = Object.fromEntries(fields.filter(f => f !== field).map(f => [f, pairs[0][1].payload[f]]));
        return {...inner, command: pairs[0][1].command, command_name: pairs[0][1].command_name, field, fixed};
    }
    if (expose.type === "enum" || expose.type === "binary") {
        // A datapoint or attribute takes a number; a command takes its command and payload.
        if (pairs.some(([, w]) => typeof w !== "number" && w?.command === undefined)) return {error: "non-numeric wire value"};
        const table = pairs.map(([v, w]) => ({value: v, wire: w}));
        const wires = table.map(t => JSON.stringify(t.wire));
        if (new Set(wires).size !== wires.length) return {error: "two values share one wire value"};
        return {kind: "lookup", table};
    }
    return {error: "non-numeric wire value"};
}

// Does the definition's own report path give the probed value back?
function reportCheck(definition, device, address, pairs, name, property) {
    const fz = definition.fromZigbee ?? [];
    const meta = {device, logger: undefined, state: {}, deviceExposesChanged: () => {}};
    let checked = 0;
    for (const [value, w] of pairs) {
        let out;
        try {
            if (address.transport === "tuya_dp") {
                const entry = (definition.meta?.tuyaDatapoints ?? []).find(d => d[0] === address.dp && (d[1] === property || d[1] === name));
                if (!entry?.[2]?.from) return {report: "none"};
                const raw = typeof w !== "number" ? Buffer.from(w.bytes) : address.dp_type === "bool" ? Boolean(w) : w;
                const back = entry[2].from(raw, meta, {}, () => {}, {});
                out = typeof back === "object" && back !== null && !Array.isArray(back) ? back[entry[1]] ?? back : back;
            } else if (address.transport === "zcl_attribute") {
                const converters = fz.filter(c => {
                    const cl = clusterOf(device, c.cluster, address.manufacturer_code);
                    const types = Array.isArray(c.type) ? c.type : [c.type];
                    return cl?.ID === address.cluster && types.some(t => t === "attributeReport" || t === "readResponse");
                });
                if (!converters.length) return {report: "none"};
                const msg = {data: {[address.attribute_name]: w, [address.attribute]: w}, endpoint: device.getEndpoint(address.ep),
                    device, type: "readResponse", cluster: address.cluster_name, linkquality: 0, groupID: 0, meta: {}};
                const result = {};
                for (const c of converters) {
                    try { Object.assign(result, c.convert(definition, msg, () => {}, {}, meta) ?? {}); } catch {}
                }
                out = result[property] ?? result[name];
            } else {
                return {report: "none"};
            }
        } catch (e) {
            return {report: "error", reason: String(e?.message ?? e).slice(0, 120)};
        }
        if (out === undefined) return {report: "none"};
        const ok = typeof value === "number" ? Math.abs(Number(out) - value) < 1e-6 : out === value;
        if (!ok) return {report: "mismatch", reason: `${JSON.stringify(value)} came back as ${JSON.stringify(out)}`};
        checked += 1;
    }
    return {report: checked ? "verified" : "none"};
}

// A converter that waits for the device's answer never finishes against a
// stand-in that sends none; such a converter is not a pure write.
const WAITS = Symbol("waits for an answer");
async function call(device, fn) {
    device.calls = [];
    let timer;
    const answer = new Promise(resolve => { timer = realSetTimeout(() => resolve(WAITS), 2000); });
    const result = await Promise.race([fn(), answer]);
    clearTimeout(timer);
    if (result === WAITS) throw new Error("converter waits for a device answer");
    return device.calls.map(c => wire(device, c));
}

function endpointNames(definition, device) {
    try { return definition.endpoint ? definition.endpoint(device) ?? {} : {}; } catch { return {}; }
}

function identities(raw) {
    const out = [];
    for (const f of raw.fingerprint ?? []) {
        if (typeof f.modelID === "string" || typeof f.manufacturerName === "string") {
            out.push({modelID: typeof f.modelID === "string" ? f.modelID : "", manufacturerName: f.manufacturerName,
                endpoints: (f.endpoints ?? []).map(e => e.ID).filter(Number.isInteger)});
        }
    }
    for (const m of raw.zigbeeModel ?? []) out.push({modelID: m, manufacturerName: undefined, endpoints: []});
    return out.length ? out : [{modelID: raw.model, manufacturerName: undefined, endpoints: []}];
}

async function parametersOf(raw) {
    const definition = prepareDefinition(raw);
    const id = identities(raw)[0];
    const probe = new Device({modelID: id.modelID, manufacturerName: id.manufacturerName, endpoints: [1]});
    const names = endpointNames(definition, probe);
    const ids = new Set([...id.endpoints, ...Object.values(names).filter(Number.isInteger)]);
    if (!ids.size) ids.add(1);
    const device = new Device({modelID: id.modelID, manufacturerName: id.manufacturerName, endpoints: [...ids].sort((a, b) => a - b)});
    try { await definition.onEvent?.({type: "start", data: {device, deviceExposesChanged: () => {}, state: {}, options: {}}}); } catch {}
    let exposes = definition.exposes;
    let dynamic = false;
    if (typeof exposes === "function") {
        dynamic = true;
        try { exposes = exposes(device, {}); } catch (e) { return {error: `exposes: ${e?.message ?? e}`}; }
    }
    const nameMap = endpointNames(definition, device);
    const params = [];
    for (const expose of leaves(exposes)) {
        const access = expose.access ?? 0;
        if (!(access & (ACCESS_SET | ACCESS_GET)) || !expose.property) continue;
        const name = expose.name ?? expose.property;
        const param = {property: expose.property, name, endpoint: expose.endpoint ?? null, type: expose.type,
            access, label: expose.label, description: expose.description, unit: expose.unit, category: expose.category,
            value_min: expose.value_min, value_max: expose.value_max, value_step: expose.value_step,
            values: expose.values, value_on: expose.value_on, value_off: expose.value_off, dynamic};
        params.push(param);
        // As Zigbee2MQTT picks one: the first whose keys include the name, or that has none.
        const converter = definition.toZigbee.find(c => (!c.key || c.key.includes(name))
            && (!c.endpoints || !expose.endpoint || c.endpoints.includes(expose.endpoint)));
        if (!converter) { param.refused = "no converter"; continue; }
        param.converter = named.get(converter) ?? null;
        const endpointId = expose.endpoint !== undefined ? nameMap[expose.endpoint] : (nameMap.default ?? device.endpoints[0].ID);
        const entity = device.getEndpoint(endpointId) ?? device.endpoints[0];
        const meta = (message) => ({device, message, state: {}, options: {}, mapped: definition, endpoint_name: expose.endpoint,
            publish: () => {}, converterOptions: {}, membersState: undefined});
        if ((access & ACCESS_SET) && converter.convertSet) {
            const values = probeValues(expose);
            if (!values) { param.refused = `cannot probe a ${expose.type}`; }
            else {
                const pairs = [];
                let address = null;
                let refused = null;
                for (const value of values) {
                    let calls;
                    try { calls = await call(device, () => converter.convertSet(entity, name, value, meta({[name]: value}))); }
                    catch (e) { refused = `set threw: ${String(e?.message ?? e).slice(0, 120)}`; break; }
                    const writes = calls.filter(c => c.error || c.address?.transport !== "zcl_read");
                    if (writes.length !== 1) { refused = `${writes.length} wire operations for one value`; break; }
                    if (writes[0].error) { refused = writes[0].error; break; }
                    if (address && !same(address, writes[0].address)) { refused = "address depends on the value"; break; }
                    address = writes[0].address;
                    pairs.push([value, writes[0].value]);
                }
                if (!refused && address) {
                    const r = rule(expose, pairs);
                    if (r.error) refused = r.error;
                    else {
                        param.write = {...address, rule: r};
                        Object.assign(param.write, reportCheck(definition, device, address, pairs, name, expose.property));
                    }
                }
                if (refused) param.refused = refused;
            }
        }
        if ((access & ACCESS_GET) && converter.convertGet) {
            try {
                const calls = await call(device, () => converter.convertGet(entity, name, meta({[name]: undefined})));
                if (calls.length === 1 && !calls[0].error) param.read = calls[0].address;
                else param.read_refused = calls.length === 1 ? calls[0].error : `${calls.length} wire operations`;
            } catch (e) {
                param.read_refused = `get threw: ${String(e?.message ?? e).slice(0, 120)}`;
            }
        }
    }
    return {parameters: params};
}

const sources = readdirSync(path.join(root, "src/devices")).filter(f => f.endsWith(".ts") && f !== "index.ts").sort();
for (const file of sources) {
    const {definitions} = require(`./dist/devices/${file.slice(0, -3)}.js`);
    for (const [i, raw] of definitions.entries()) {
        let result;
        try { result = await parametersOf(raw); } catch (e) { result = {error: String(e?.message ?? e).slice(0, 200)}; }
        process.stdout.write(JSON.stringify({source: "z2m", revision, path: `src/devices/${file}`, symbol: `definitions[${i}]`,
            model: raw.model, vendor: raw.vendor, ...result}) + "\n");
    }
}
