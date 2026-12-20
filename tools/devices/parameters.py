"""Merge the three parameter intakes into the device parameter table.

Usage:
  python3 tools/devices/parameters.py \
      --z2m z2m.jsonl --z2m-parameters z2m-parameters.jsonl \
      --deconz deconz-parameters.jsonl --zha zha-parameters.jsonl \
      --output crates/zigbee-devices/profiles/parameters.json \
      --report tools/devices/PARAMETERS-COVERAGE.md

A parameter is one value of a device that can be set or read: where it lives
on the wire (a ZCL attribute, a ZCL command or a Tuya datapoint), how a value
maps to the wire, its range or choices, and which sources describe it.

Sources are merged per device and per wire address. Two sources naming the
same address with the same value rule corroborate each other. Two sources
naming the same address with different rules (in the same unit) conflict: the
parameter stays readable but is not writable until a reviewed profile settles
it. A parameter from a single source is writable and marked as such.
"""

import argparse
import collections
import hashlib
import json
import re
import sys

SOURCE_ORDER = ("z2m", "zha", "deconz")
# The value a person names: Zigbee2MQTT's, else ZHA's, else deCONZ's.


def load(path):
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            if line.startswith("{"):
                yield json.loads(line)


def address_key(write):
    if write["transport"] == "tuya_dp":
        return ("tuya_dp", write["dp"])
    if write["transport"] == "zcl_attribute":
        return ("zcl_attribute", write["cluster"], write["attribute"])
    if write["transport"] == "zcl_command":
        return ("zcl_command", write["cluster"], write.get("command"))
    return (write["transport"],)


def wire_address(write):
    """The address a bridge needs, without source-specific annotations."""
    keep = {
        "tuya_dp": ("transport", "dp", "dp_type", "command"),
        "zcl_attribute": ("transport", "ep", "cluster", "attribute", "type", "manufacturer_code"),
        "zcl_command": ("transport", "ep", "cluster", "manufacturer_code"),
    }[write["transport"]]
    return {k: write.get(k) for k in keep}


def z2m_parameters(identity, row):
    out = []
    for p in row.get("parameters", []):
        write = p.get("write")
        read = p.get("read")
        if not write and not read:
            continue
        kind = {"numeric": "number", "enum": "enum", "binary": "bool"}.get(p["type"], p["type"])
        param = {"source": "z2m", "name": p["property"], "label": p.get("label"), "description": p.get("description"),
                 "unit": p.get("unit"), "kind": kind, "category": p.get("category"),
                 "min": p.get("value_min"), "max": p.get("value_max"), "step": p.get("value_step"),
                 "values": p.get("values"), "readable": bool(p["access"] & 1 or read), "writable_by_source": bool(p["access"] & 2)}
        if kind == "bool":
            param["values"] = [p.get("value_on"), p.get("value_off")]
        if write:
            param["write"] = {**wire_address(write), "rule": write["rule"]}
            param["report"] = write.get("report", "none")
            param["key"] = address_key(write)
        elif p.get("refused"):
            param["refused"] = p["refused"]
        if read:
            param["read"] = read
            param.setdefault("key", ("read", json.dumps(read, sort_keys=True)))
        if "key" not in param:
            continue
        out.append(param)
    return out


def deconz_parameters(row):
    out = []
    for sub in row["subdevices"]:
        for p in sub["parameters"]:
            write = p.get("write")
            if not write:
                continue
            values = None
            kind = "number"
            if p.get("datatype") == "Bool":
                kind, values = "bool", [True, False]
            elif p.get("datatype") == "String":
                kind, values = "enum", [t["value"] for t in write["rule"].get("table", [])]
            rng = p.get("range") or [None, None]
            out.append({"source": "deconz", "name": p["name"], "description": p.get("description"), "kind": kind,
                        "min": rng[0], "max": rng[1], "values": values, "unit": None, "readable": True,
                        "write": {**wire_address(write), "rule": write["rule"]}, "report": write.get("report", "none"),
                        "key": address_key(write)})
    return out


def zha_parameters(row):
    out = []
    for p in row["parameters"]:
        write = p.get("write")
        if not write:
            continue
        kind = {"number": "number", "zclenum": "enum", "switch": "bool", "writeattributebutton": "action"}[p["kind"]]
        values = p.get("values")
        if kind == "bool":
            values = [True, False]
        out.append({"source": "zha", "name": p["name"], "label": p.get("label"), "kind": kind,
                    "category": "config" if p.get("entity_type") == "config" else None,
                    "min": p.get("min"), "max": p.get("max"), "step": p.get("step"), "unit": p.get("unit"),
                    "values": values, "readable": kind != "action",
                    "write": {**wire_address(write), "rule": write["rule"]}, "report": "none",
                    "key": address_key(write)})
    return out


UNIT_ALIASES = {"m": "m", "meters": "m", "s": "s", "seconds": "s", "°c": "°C", "%": "%"}


def unit(u):
    return UNIT_ALIASES.get(str(u).lower(), u) if u else None


def merge(params):
    """Params of one device from all sources -> merged parameters."""
    by_key = collections.OrderedDict()
    for p in sorted(params, key=lambda p: SOURCE_ORDER.index(p["source"])):
        by_key.setdefault(p["key"], []).append(p)
    merged = []
    for key, group in by_key.items():
        primary = group[0]
        sources = sorted({p["source"] for p in group}, key=SOURCE_ORDER.index)
        out = {k: v for k, v in primary.items() if k not in ("source", "key", "writable_by_source") and v is not None}
        out["sources"] = sources
        conflict = None
        if primary.get("write"):
            for other in group[1:]:
                if other["source"] == primary["source"] or not other.get("write"):
                    continue
                r1, r2 = primary["write"]["rule"], other["write"]["rule"]
                comparable = unit(primary.get("unit")) and unit(primary.get("unit")) == unit(other.get("unit"))
                if comparable and r1["kind"] == r2["kind"] == "linear" and (
                        abs(r1["scale"] - r2["scale"]) > 1e-9 or abs(r1["offset"] - r2["offset"]) > 1e-9):
                    conflict = f"{other['source']} maps it as {r2['scale']}x+{r2['offset']}"
                if comparable and r1 == r2 and primary.get("min") is not None and other.get("min") is not None:
                    # Same unit and rule: accept only values both sources allow.
                    lo, hi = max(primary["min"], other["min"]), min(primary["max"], other["max"])
                    if lo <= hi and (lo, hi) != (primary["min"], primary["max"]):
                        out["min"], out["max"] = lo, hi
                        out["range_note"] = f"narrowed to the range {primary['source']} and {other['source']} both allow"
            names = sorted({p["name"] for p in group[1:] if p["name"] != primary["name"]})
            if names:
                out["aliases"] = names
        out["corroborated"] = len(sources) > 1 and conflict is None
        if conflict:
            out["conflict"] = conflict
        out["writable"] = bool(primary.get("write")) and conflict is None
        merged.append(out)
    return merged


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--z2m", required=True)
    parser.add_argument("--z2m-parameters", required=True)
    parser.add_argument("--deconz", required=True)
    parser.add_argument("--zha", required=True)
    parser.add_argument("--zha-revision", required=True, help="the zha-device-handlers commit the intake ran on")
    parser.add_argument("--output", required=True)
    parser.add_argument("--report", required=True)
    args = parser.parse_args()

    identities = {(r["path"], r["symbol"]): r for r in load(args.z2m)}
    revisions = {"zha": args.zha_revision}
    refusals = collections.defaultdict(collections.Counter)
    # (manufacturer or "", model) -> source -> [params]; z2m model-only selectors use "".
    devices = collections.defaultdict(lambda: collections.defaultdict(list))
    labels = {}
    stats = collections.Counter()
    for row in load(args.z2m_parameters):
        revisions["z2m"] = row["revision"]
        ident = identities.get((row["path"], row["symbol"]))
        if ident is None:
            sys.exit(f"{row['path']} {row['symbol']} missing from {args.z2m}")
        for p in row.get("parameters", []):
            if p["access"] & 2:
                refusals["z2m"]["settable values"] += 1
                refusals["z2m"][p.get("refused") and "refused: " + re.sub(r"\d+", "N", p["refused"])[:60] or "mapped"] += 1
        params = z2m_parameters(ident, row)
        stats["z2m definitions"] += 1
        stats["z2m parameters"] += len(params)
        keys = {("", m) for m in ident["zigbee_models"]}
        for f in ident["fingerprints"]:
            model, maker = f.get("modelID"), f.get("manufacturerName")
            if isinstance(model, str) or isinstance(maker, str):
                keys.add((maker if isinstance(maker, str) else "", model if isinstance(model, str) else ""))
        for k in keys:
            if not devices[k]["z2m"]:
                devices[k]["z2m"] = params
                labels.setdefault(k, f"{ident['vendor']} {ident['display_model']}")
    for row in load(args.deconz):
        revisions["deconz"] = row["revision"]
        if row["requires_review"]:
            stats["deconz pairs needing review, skipped"] += 1
            continue
        for sub in row["subdevices"]:
            for p in sub["parameters"]:
                if p.get("write") or p.get("refused"):
                    refusals["deconz"]["writable config items"] += 1
                    refusals["deconz"][p.get("refused") and "refused: " + p["refused"][:60] or "mapped"] += 1
        params = deconz_parameters(row)
        stats["deconz parameters"] += len(params)
        devices[(row["manufacturer"] or "", row["model"] or "")]["deconz"].extend(params)
    for row in load(args.zha):
        if row["filters"]:
            stats["zha entries with extra match filters, skipped"] += 1
            continue
        for p in row["parameters"]:
            refusals["zha"]["settable entities"] += 1
            refusals["zha"][p.get("refused") and "refused: " + p["refused"][:60] or "mapped"] += 1
        params = zha_parameters(row)
        stats["zha parameters"] += len(params)
        devices[(row["manufacturer"] or "", row["model"] or "")]["zha"].extend(params)

    table, index = [], {}
    out_devices = []
    for (maker, model), by_source in sorted(devices.items()):
        params = [p for source in SOURCE_ORDER for p in by_source.get(source, [])]
        # A Zigbee2MQTT definition matched by model alone also applies here.
        if maker and not by_source.get("z2m") and devices.get(("", model), {}).get("z2m"):
            params = devices[("", model)]["z2m"] + params
        merged = merge(params)
        if not merged:
            continue
        refs = []
        for p in merged:
            blob = json.dumps(p, sort_keys=True, ensure_ascii=False)
            if blob not in index:
                index[blob] = len(table)
                table.append(p)
            refs.append(index[blob])
            stats["merged parameters"] += 1
            stats["writable"] += p["writable"]
            stats["corroborated"] += p["corroborated"]
            stats["conflicts"] += "conflict" in p
        out_devices.append({"manufacturer": maker or None, "model": model, "label": labels.get((maker, model)), "parameters": refs})
    # One record per line, so a regeneration's diff shows each changed parameter.
    def line(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    with open(args.output, "w", encoding="utf-8") as handle:
        handle.write('{"schema":1,\n"sources":' + line(revisions) + ',\n"parameters":[\n')
        handle.write(",\n".join(line(p) for p in table))
        handle.write('\n],\n"devices":[\n')
        handle.write(",\n".join(line(d) for d in out_devices))
        handle.write("\n]}\n")
    stats["devices"] = len(out_devices)
    stats["distinct parameter shapes"] = len(table)
    with open(args.report, "w", encoding="utf-8") as handle:
        handle.write("# Device parameter coverage\n\nGenerated by `tools/devices/parameters.py`.\n\n| Measure | Count |\n|---|---|\n")
        for k, v in sorted(stats.items()):
            handle.write(f"| {k} | {v} |\n")
        for source in SOURCE_ORDER:
            handle.write(f"\n## {source}\n\n| Outcome | Count |\n|---|---|\n")
            for k, v in sorted(refusals[source].items(), key=lambda kv: -kv[1])[:20]:
                handle.write(f"| {k} | {v} |\n")
        handle.write("\n| Source | Revision |\n|---|---|\n")
        for k, v in sorted(revisions.items()):
            handle.write(f"| {k} | `{v}` |\n")
    print(json.dumps(stats, indent=1))


if __name__ == "__main__":
    main()
