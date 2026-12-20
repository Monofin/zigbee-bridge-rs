"""Index the settable entities of ZHA v2 quirks, with their wire addresses.

Usage: python3 tools/devices/zha_parameters.py > zha-parameters.jsonl

Run it with zha-quirks (and its locked zha and zigpy) installed from the
recorded checkout, in a build sandbox with no network, adapter or broker. It
imports every quirk, as ZHA does on start, and reads the registered quirk
definitions: number, select (enum), switch and write-attribute button
entities, the cluster each one writes and, for Tuya MCU quirks, the datapoint
behind it. Value converters are run on probe values to learn the rule; nothing
talks to a device. One line per manufacturer/model pair.
Upstream is Apache-2.0; retain its notice with derived listings.
"""

import enum
import json
import math
import sys
import warnings

warnings.simplefilter("ignore")

import zhaquirks  # noqa: E402
import zigpy.types as t  # noqa: E402
from zigpy.zcl import Cluster, foundation  # noqa: E402

zhaquirks.setup()
from zha.quirks import DEVICE_REGISTRY  # noqa: E402

SETTABLE = {"NumberMetadata", "ZCLEnumMetadata", "SwitchMetadata", "WriteAttributeButtonMetadata"}
TUYA_MCU_CLUSTER = 0xEF00


def zcl_type(python_type):
    try:
        return int(foundation.DataType.from_python_type(python_type).type_id)
    except (KeyError, ValueError, AttributeError, TypeError):
        return None


def clusters_of(entry):
    """Replacement and added clusters by (endpoint, cluster id)."""
    found = {}
    for transform in entry.zigpy_transforms:
        cluster = getattr(transform, "cluster", None)
        if isinstance(cluster, type) and issubclass(cluster, Cluster):
            endpoint = getattr(transform, "endpoint_id", 1)
            found[(endpoint, cluster.cluster_id)] = cluster
    return found


def tuya_mapping(cluster, endpoint, attribute):
    for dp, mappings in getattr(cluster, "dp_to_attribute", {}).items():
        for m in mappings if isinstance(mappings, list) else [mappings]:
            names = m.attribute_name if isinstance(m.attribute_name, tuple) else (m.attribute_name,)
            if attribute in names and (m.endpoint_id in (None, endpoint)):
                return dp, m
    return None, None


def number_probes(meta):
    lo, hi, step = meta.min, meta.max, meta.step or 1
    if lo is None or hi is None:
        return [0, 1, 2, 7, 100]
    points = {lo, hi}
    for f in (0.25, 0.5, 0.75):
        points.add(round(lo + round((hi - lo) * f / step) * step, 6))
    return sorted(p for p in points if lo <= p <= hi)


def to_wire(value):
    if isinstance(value, enum.Enum):
        return int(value.value)
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return value
    return None


def fit(pairs):
    (v0, w0), rest = pairs[0], pairs[1:]
    other = next(((v, w) for v, w in rest if v != v0), None)
    if other is None:
        return None
    scale = (other[1] - w0) / (other[0] - v0)
    offset = w0 - scale * v0
    if scale == 0 or not all(abs(round(scale * v + offset) - w) < 1e-6 or abs(scale * v + offset - w) < 1e-6 for v, w in pairs):
        return None
    return {"kind": "linear", "scale": float(f"{scale:.12g}"), "offset": float(f"{offset:.12g}")}


def parameter(meta, entry_clusters):
    kind = type(meta).__name__
    endpoint, cluster_id = meta.endpoint_id, meta.cluster_id
    name = meta.attribute_name
    param = {"name": name, "label": meta.fallback_name, "kind": kind.removesuffix("Metadata").lower(),
             "entity_type": str(meta.entity_type.value), "endpoint": endpoint, "cluster": cluster_id}
    cluster = entry_clusters.get((endpoint, cluster_id)) or Cluster._registry.get(cluster_id)
    if cluster is None:
        param["refused"] = "unknown cluster"
        return param
    multiplier = getattr(meta, "multiplier", None) or 1
    # Value as shown -> cluster attribute value.
    if kind == "NumberMetadata":
        param.update(min=meta.min, max=meta.max, step=meta.step, unit=str(getattr(meta.unit, "value", meta.unit)) if meta.unit else None)
        probes = number_probes(meta)
        attr_values = [(v, v / multiplier) for v in probes]
    elif kind == "ZCLEnumMetadata":
        members = list(meta.enum)
        param["values"] = [m.name for m in members]
        attr_values = [(m.name, m) for m in members]
    elif kind == "SwitchMetadata":
        on, off = (meta.off_value, meta.on_value) if meta.force_inverted else (meta.on_value, meta.off_value)
        attr_values = [(True, on), (False, off)]
    else:
        attr_values = [("press", meta.attribute_value)]
    dp, mapping = (None, None)
    if cluster.cluster_id == TUYA_MCU_CLUSTER or hasattr(cluster, "dp_to_attribute"):
        # The entity may sit on a helper cluster: look for the datapoint on any
        # Tuya MCU cluster of the same endpoint.
        for (ep, _cid), c in entry_clusters.items():
            if ep == endpoint and hasattr(c, "dp_to_attribute"):
                dp, mapping = tuya_mapping(c, endpoint, name)
                if dp is not None:
                    tuya_cluster = c
                    break
    if dp is not None:
        converter = (getattr(tuya_cluster, "attributes_to_dp_converters", {}) or {}).get(dp) \
            or getattr(mapping, "dp_converter", None)
        attr = tuya_cluster.attributes_by_name.get(name) if hasattr(tuya_cluster, "attributes_by_name") else None
        pairs = []
        for shown, value in attr_values:
            try:
                if attr is not None and kind == "NumberMetadata":
                    value = attr.type(round(value)) if issubclass(attr.type, int) and not issubclass(attr.type, enum.Enum) else value
                raw = converter(value) if converter else value
            except Exception as error:  # upstream converter failed on a probe
                param["refused"] = f"converter threw: {error}"[:120]
                return param
            wire = to_wire(raw)
            if wire is None:
                param["refused"] = "non-numeric datapoint value"
                return param
            pairs.append((shown, wire))
        attr_type = attr.type if attr is not None else None
        dp_type = "bool" if attr_type is not None and issubclass(attr_type, t.Bool) or kind == "SwitchMetadata" and attr_type is None \
            else "enum" if attr_type is not None and issubclass(attr_type, enum.Enum) else "value"
        address = {"transport": "tuya_dp", "ep": endpoint, "dp": dp, "dp_type": dp_type}
    else:
        attr = cluster.attributes_by_name.get(name)
        if attr is None:
            param["refused"] = "unknown attribute"
            return param
        mfr = getattr(cluster, "manufacturer_id_override", None) if attr.is_manufacturer_specific else None
        # Without an override the device's own code is used; the table cannot know it.
        mfr = mfr if isinstance(mfr, int) else None
        address = {"transport": "zcl_attribute", "ep": endpoint, "cluster": cluster.cluster_id,
                   "attribute": attr.id, "type": zcl_type(attr.type), "manufacturer_code": mfr,
                   "manufacturer_specific": bool(attr.is_manufacturer_specific)}
        pairs = []
        for shown, value in attr_values:
            wire = to_wire(value)
            if wire is None:
                param["refused"] = "non-numeric attribute value"
                return param
            if kind == "NumberMetadata" and issubclass(attr.type, int):
                wire = round(wire)
            pairs.append((shown, wire))
    if kind == "NumberMetadata":
        rule = fit(pairs)
        if rule is None:
            param["refused"] = "not linear"
            return param
    else:
        rule = {"kind": "lookup", "table": [{"value": v, "wire": w} for v, w in pairs]}
    param["write"] = {**address, "rule": rule}
    return param


def main():
    seen = set()
    for model_info, entries in DEVICE_REGISTRY._registry.items():
        for entry in entries:
            definition = getattr(entry.zha_device_factory, "quirk_definition", None)
            if definition is None:
                continue
            settable = [m for m in definition.entity_metadata if type(m).__name__ in SETTABLE]
            if not settable:
                continue
            key = (model_info.manufacturer, model_info.model, entry.source.file, entry.source.line)
            if key in seen:
                continue
            seen.add(key)
            clusters = clusters_of(entry)
            params = []
            for meta in settable:
                try:
                    params.append(parameter(meta, clusters))
                except Exception as error:  # report, never stop the whole intake
                    params.append({"name": getattr(meta, "attribute_name", None), "refused": f"error: {error}"[:120]})
            path = entry.source.file.split("site-packages/", 1)[-1]
            print(json.dumps({"source": "zha", "path": path, "line": entry.source.line,
                              "manufacturer": model_info.manufacturer, "model": model_info.model,
                              "filters": bool(entry.device_match.filters), "parameters": params},
                             ensure_ascii=True, separators=(",", ":"), default=str))


if __name__ == "__main__":
    sys.exit(main())
