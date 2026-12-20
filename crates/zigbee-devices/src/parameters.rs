//! Per-device parameters generated from the upstream device descriptions.
//!
//! `profiles/parameters.json` is produced by `tools/devices/parameters.py` from
//! Zigbee2MQTT, ZHA and deCONZ. Each parameter names one value of a device that
//! can be set or read, where it lives on the wire and how a value maps to the
//! wire. The reviewed profiles elsewhere in this crate take precedence over a
//! generated parameter at the same address; this module only describes and
//! encodes, it never sends.
use crate::lighting::Request;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value as Json, json};
use std::{collections::HashMap, sync::OnceLock};
use zigbee_zcl::{
    Direction, Frame, FrameType, Header, attributes::AttributeValue, foundation::Payload,
    value::Value,
};

pub const TUYA_CLUSTER: u16 = 0xef00;

#[derive(Deserialize)]
struct Document {
    schema: u32,
    sources: HashMap<String, String>,
    parameters: Vec<Parameter>,
    devices: Vec<DeviceRow>,
}
#[derive(Deserialize)]
struct DeviceRow {
    manufacturer: Option<String>,
    model: String,
    label: Option<String>,
    parameters: Vec<usize>,
}

/// How a value maps to the wire.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Rule {
    /// wire = value * scale + offset, rounded to an integer.
    Linear { scale: f64, offset: f64 },
    /// One wire value per named value.
    Lookup { table: Vec<Entry> },
}
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Entry {
    pub value: Json,
    pub wire: Json,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "transport", rename_all = "snake_case")]
pub enum Address {
    ZclAttribute {
        ep: Option<u8>,
        cluster: u16,
        attribute: u16,
        #[serde(rename = "type")]
        ty: Option<u8>,
        manufacturer_code: Option<u16>,
    },
    TuyaDp {
        dp: u8,
        dp_type: Option<String>,
        command: Option<String>,
    },
    ZclCommand {
        ep: Option<u8>,
        cluster: u16,
        manufacturer_code: Option<u16>,
    },
}

#[derive(Clone, Debug, Deserialize)]
pub struct Write {
    #[serde(flatten)]
    pub address: Address,
    pub rule: Rule,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Parameter {
    pub name: String,
    pub label: Option<String>,
    pub description: Option<String>,
    pub unit: Option<String>,
    /// number, enum, bool, action, text, list or composite.
    pub kind: String,
    pub category: Option<String>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub values: Option<Vec<Json>>,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub write: Option<Write>,
    pub read: Option<Json>,
    pub report: Option<String>,
    pub sources: Vec<String>,
    pub corroborated: bool,
    pub conflict: Option<String>,
    pub writable: bool,
    pub refused: Option<String>,
    pub range_note: Option<String>,
}

pub struct Table {
    sources: HashMap<String, String>,
    parameters: Vec<Parameter>,
    devices: HashMap<(String, String), (Option<String>, Vec<usize>)>,
}

/// The parameters of one device model.
#[derive(Clone, Copy)]
pub struct Device {
    table: &'static Table,
    label: Option<&'static str>,
    refs: &'static [usize],
}

impl Table {
    pub fn builtin() -> Result<&'static Self> {
        static TABLE: OnceLock<Result<Table, String>> = OnceLock::new();
        TABLE
            .get_or_init(|| Self::load(include_str!("../profiles/parameters.json")).map_err(|e| format!("{e:#}")))
            .as_ref()
            .map_err(|e| anyhow::anyhow!("{e}"))
    }
    pub fn load(text: &str) -> Result<Self> {
        let doc: Document = serde_json::from_str(text).context("parameter table")?;
        ensure!(doc.schema == 1, "unsupported parameter table schema {}", doc.schema);
        let mut devices = HashMap::new();
        for row in doc.devices {
            ensure!(
                row.parameters.iter().all(|&i| i < doc.parameters.len()),
                "parameter reference out of range for {}",
                row.model
            );
            devices.insert((row.manufacturer.unwrap_or_default(), row.model), (row.label, row.parameters));
        }
        Ok(Self { sources: doc.sources, parameters: doc.parameters, devices })
    }
    /// Upstream revisions the table was generated from.
    pub fn sources(&self) -> &HashMap<String, String> {
        &self.sources
    }
    /// A device by its Basic cluster manufacturer name and model identifier.
    /// A description for this manufacturer wins over one for the model alone.
    pub fn device(&'static self, manufacturer: &str, model: &str) -> Option<Device> {
        let (label, refs) = self
            .devices
            .get(&(manufacturer.to_owned(), model.to_owned()))
            .or_else(|| self.devices.get(&(String::new(), model.to_owned())))?;
        Some(Device { table: self, label: label.as_deref(), refs })
    }
}

impl Device {
    pub fn label(&self) -> Option<&'static str> {
        self.label
    }
    pub fn parameters(&self) -> impl Iterator<Item = &'static Parameter> + '_ {
        self.refs.iter().map(|&i| &self.table.parameters[i])
    }
    /// By name or by an alias another source gives it.
    pub fn parameter(&self, name: &str) -> Option<&'static Parameter> {
        let mut all = self.parameters();
        all.find(|p| p.name == name).or_else(|| self.parameters().find(|p| p.aliases.iter().any(|a| a == name)))
    }
    /// The parameter a Tuya datapoint report belongs to.
    pub fn tuya_parameter(&self, dp: u8) -> Option<&'static Parameter> {
        self.parameters().find(|p| matches!(p.write.as_ref().map(|w| &w.address), Some(Address::TuyaDp { dp: d, .. }) if *d == dp))
    }
    /// The parameters a ZCL attribute report belongs to.
    pub fn zcl_parameters(&self, cluster: u16, attribute: u16) -> impl Iterator<Item = &'static Parameter> + '_ {
        self.parameters().filter(move |p| {
            matches!(p.write.as_ref().map(|w| &w.address),
                Some(Address::ZclAttribute { cluster: c, attribute: a, .. }) if *c == cluster && *a == attribute)
        })
    }
}

impl Parameter {
    /// Whether the wire carries a ZCL floating-point attribute.
    fn float_wire(&self) -> bool {
        matches!(self.write.as_ref().map(|w| &w.address), Some(Address::ZclAttribute { ty: Some(0x38..=0x3a), .. }))
    }
    /// Check a requested value and turn it into its wire number: an integer,
    /// except for a floating-point attribute.
    pub fn encode(&self, value: &Json) -> Result<f64> {
        ensure!(self.writable, "{} is not writable{}", self.name,
            self.conflict.as_deref().map(|c| format!(": the sources disagree ({c})")).unwrap_or_default());
        let write = self.write.as_ref().context("no write mapping")?;
        ensure!(!matches!(write.address, Address::ZclCommand { .. }),
            "{} is a command; set it through its standard control", self.name);
        match &write.rule {
            Rule::Linear { scale, offset } => {
                let x = value.as_f64().context("expected a number")?;
                if let Some(min) = self.min {
                    ensure!(x >= min - 1e-9, "{x} is below the minimum {min}");
                }
                if let Some(max) = self.max {
                    ensure!(x <= max + 1e-9, "{x} is above the maximum {max}");
                }
                // The limits themselves are always allowed, even off the step grid.
                let at_limit = [self.min, self.max].into_iter().flatten().any(|l| (l - x).abs() < 1e-9);
                if let (Some(step), Some(min), false) = (self.step, self.min, at_limit) {
                    let units = (x - min) / step;
                    ensure!((units - units.round()).abs() < 1e-6, "{x} is not a multiple of the step {step} from {min}");
                }
                let wire = x * scale + offset;
                if self.float_wire() {
                    return Ok(wire);
                }
                ensure!((wire - wire.round()).abs() < 1e-6, "{x} cannot be represented on the wire exactly");
                Ok(wire.round())
            }
            Rule::Lookup { table } => {
                let entry = table.iter().find(|e| same(&e.value, value)).with_context(|| {
                    let choices: Vec<String> = table.iter().map(|e| e.value.to_string()).collect();
                    format!("expected one of {}", choices.join(", "))
                })?;
                entry.wire.as_f64().or_else(|| entry.wire.as_bool().map(f64::from)).context("lookup gives no wire number")
            }
        }
    }
    /// A wire number back to the value, if the rule covers it.
    pub fn decode(&self, wire: f64) -> Option<Json> {
        match &self.write.as_ref()?.rule {
            Rule::Linear { scale, offset } => {
                let x = (wire - offset) / scale;
                let x = (x * 1e9).round() / 1e9;
                Some(if x.fract() == 0.0 && x.abs() < 9e15 { json!(x as i64) } else { json!(x) })
            }
            Rule::Lookup { table } => table
                .iter()
                .find(|e| e.wire.as_f64().or_else(|| e.wire.as_bool().map(f64::from)) == Some(wire))
                .map(|e| e.value.clone()),
        }
    }
    /// The Write Attributes or Tuya datapoint request for a value.
    pub fn set(&self, endpoint: u8, value: &Json, sequence: u8) -> Result<Request> {
        let wire = self.encode(value)?;
        match &self.write.as_ref().context("no write mapping")?.address {
            Address::ZclAttribute { ep, cluster, attribute, ty, manufacturer_code } => {
                let ty = ty.context("attribute type unknown")?;
                let bytes = number_bytes(ty, wire)?;
                let value = Value::from_bytes(ty.try_into().map_err(|e| anyhow::anyhow!("{e:?}"))?, &bytes)
                    .map_err(|e| anyhow::anyhow!("{e:?}"))?;
                let payload = Payload::WriteAttributes(vec![AttributeValue { id: *attribute, value }]);
                Ok(Request {
                    endpoint: ep.filter(|e| (1..=240).contains(e)).unwrap_or(endpoint),
                    cluster: *cluster,
                    frame: general(payload, *manufacturer_code, sequence)?,
                })
            }
            Address::TuyaDp { dp, dp_type, command } => {
                let (kind, data): (u8, Vec<u8>) = match dp_type.as_deref().unwrap_or("value") {
                    "bool" => (1, vec![u8::from(wire != 0.0)]),
                    "value" => (2, i32::try_from(wire as i64)?.to_be_bytes().to_vec()),
                    "enum" => (4, vec![u8::try_from(wire as i64)?]),
                    "bitmap" => (5, vec![u8::try_from(wire as i64)?]),
                    other => bail!("cannot set a Tuya {other} datapoint"),
                };
                let command_id = match command.as_deref().unwrap_or("dataRequest") {
                    "dataRequest" => 0x00,
                    "sendData" => 0x04,
                    other => bail!("unknown Tuya command {other}"),
                };
                // Transaction number 1, as the upstream datapoint converters send.
                let mut payload = 1u16.to_le_bytes().to_vec();
                payload.extend([*dp, kind]);
                payload.extend((data.len() as u16).to_be_bytes());
                payload.extend(data);
                let mut frame = Vec::new();
                Frame {
                    header: Header {
                        frame_type: FrameType::ClusterSpecific,
                        manufacturer: None,
                        direction: Direction::ClientToServer,
                        disable_default_response: true,
                        sequence,
                        command_id,
                    },
                    payload: &payload,
                }
                .encode_into(&mut frame);
                Ok(Request { endpoint, cluster: TUYA_CLUSTER, frame })
            }
            Address::ZclCommand { .. } => bail!("{} is a command; set it through its standard control", self.name),
        }
    }
    /// A Read Attributes request, for a parameter held in a ZCL attribute.
    pub fn read_request(&self, endpoint: u8, sequence: u8) -> Result<Request> {
        match &self.write.as_ref().context("no wire address")?.address {
            Address::ZclAttribute { ep, cluster, attribute, manufacturer_code, .. } => Ok(Request {
                endpoint: ep.filter(|e| (1..=240).contains(e)).unwrap_or(endpoint),
                cluster: *cluster,
                frame: general(Payload::ReadAttributes(vec![*attribute]), *manufacturer_code, sequence)?,
            }),
            Address::TuyaDp { .. } => Ok(tuya_query(endpoint, sequence)),
            Address::ZclCommand { .. } => bail!("{} is a command and cannot be read", self.name),
        }
    }
    /// The value a Tuya datapoint record carries for this parameter.
    pub fn observe_tuya(&self, kind: u8, bytes: &[u8]) -> Option<Json> {
        let wire = match (kind, bytes) {
            (1 | 4 | 5, [b]) => f64::from(*b),
            (2, b) if b.len() == 4 => f64::from(i32::from_be_bytes(b.try_into().ok()?)),
            _ => return None,
        };
        self.decode(wire)
    }
    /// The value a ZCL attribute carries for this parameter.
    pub fn observe_zcl(&self, value: &Value<'_>) -> Option<Json> {
        self.decode(number_value(value.data_type().id(), value.as_bytes())?)
    }
}

/// Ask a Tuya MCU to report all its datapoints (command 0x03, no payload).
pub fn tuya_query(endpoint: u8, sequence: u8) -> Request {
    let mut frame = Vec::new();
    Frame {
        header: Header {
            frame_type: FrameType::ClusterSpecific,
            manufacturer: None,
            direction: Direction::ClientToServer,
            disable_default_response: true,
            sequence,
            command_id: 0x03,
        },
        payload: &[],
    }
    .encode_into(&mut frame);
    Request { endpoint, cluster: TUYA_CLUSTER, frame }
}

fn general(payload: Payload<'_>, manufacturer: Option<u16>, sequence: u8) -> Result<Vec<u8>> {
    let command_id = payload.command() as u8;
    let bytes = payload.encode().map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let mut frame = Vec::new();
    Frame {
        header: Header {
            frame_type: FrameType::General,
            manufacturer,
            direction: Direction::ClientToServer,
            disable_default_response: false,
            sequence,
            command_id,
        },
        payload: &bytes,
    }
    .encode_into(&mut frame);
    Ok(frame)
}

fn same(a: &Json, b: &Json) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => (x - y).abs() < 1e-9,
        _ => a == b,
    }
}

/// Little-endian bytes of a number for a ZCL integer, enumeration, bitmap,
/// boolean, discrete or floating-point data type.
fn number_bytes(ty: u8, x: f64) -> Result<Vec<u8>> {
    let width: usize = match ty {
        0x10 | 0x30 => 1,
        0x31 => 2,
        0x08..=0x0f | 0x18..=0x1f | 0x20..=0x27 | 0x28..=0x2f => usize::from(ty & 7) + 1,
        0x39 => return Ok((x as f32).to_le_bytes().to_vec()),
        0x3a => return Ok(x.to_le_bytes().to_vec()),
        _ => bail!("cannot write ZCL data type {ty:#04x} as a number"),
    };
    ensure!(x.fract() == 0.0, "{x} is not a whole number");
    let n = x as i64;
    let signed = (0x28..=0x2f).contains(&ty);
    let bits = 8 * width as u32;
    if signed {
        let lo = -(1i128 << (bits - 1));
        let hi = (1i128 << (bits - 1)) - 1;
        ensure!((lo..=hi).contains(&i128::from(n)), "{n} does not fit the attribute's type");
    } else {
        ensure!(n >= 0 && (bits >= 64 || (n as u128) < (1u128 << bits)), "{n} does not fit the attribute's type");
        if ty == 0x10 {
            ensure!(n <= 1, "a boolean attribute takes 0 or 1");
        }
    }
    Ok(n.to_le_bytes()[..width].to_vec())
}

fn number_value(ty: u8, bytes: &[u8]) -> Option<f64> {
    let width = bytes.len();
    if width == 0 || width > 8 {
        return None;
    }
    match (ty, width) {
        (0x39, 4) => return Some(f64::from(f32::from_le_bytes(bytes.try_into().ok()?))),
        (0x3a, 8) => return Some(f64::from_le_bytes(bytes.try_into().ok()?)),
        (0x38, _) => return None,
        _ => {}
    }
    let mut buf = [0u8; 8];
    buf[..width].copy_from_slice(bytes);
    let raw = i64::from_le_bytes(buf);
    if (0x28..=0x2f).contains(&ty) {
        let shift = 64 - 8 * width as u32;
        Some(((raw << shift) >> shift) as f64)
    } else {
        Some(raw as f64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_utility_corridor_radar_is_described_by_all_three_sources() -> Result<()> {
        let table = Table::builtin()?;
        let radar = table.device("_TZE204_qasjif9e", "TS0601").context("radar")?;
        let range = radar.parameter("maximum_range").context("maximum range")?;
        assert_eq!(range.sources, ["z2m", "zha", "deconz"]);
        assert!(range.corroborated && range.writable);
        // 4.5 m is 450 cm on datapoint 4, a 32-bit big-endian value.
        let request = range.set(1, &json!(4.5), 7)?;
        assert_eq!(request.cluster, TUYA_CLUSTER);
        assert_eq!(request.frame, [0x11, 7, 0, 1, 0, 4, 2, 0, 4, 0, 0, 1, 0xc2]);
        assert_eq!(range.observe_tuya(2, &450i32.to_be_bytes()), Some(json!(4.5)));
        assert!(range.set(1, &json!(20), 7).is_err());
        // deCONZ's name for the same datapoint finds it too.
        assert_eq!(radar.parameter("config/triggerdistance").map(|p| &p.name), Some(&range.name));
        let fading = radar.parameter("fading_time").context("fading time")?;
        assert_eq!(fading.encode(&json!(30))?, 300.0);
        Ok(())
    }

    #[test]
    fn every_writable_parameter_takes_its_own_limits_and_choices() -> Result<()> {
        let table = Table::builtin()?;
        let mut checked = 0;
        let attribute_or_datapoint =
            |p: &&Parameter| !matches!(p.write.as_ref().map(|w| &w.address), Some(Address::ZclCommand { .. }));
        for p in table.parameters.iter().filter(|p| p.writable).filter(attribute_or_datapoint) {
            let probes: Vec<Json> = match &p.write.as_ref().unwrap().rule {
                Rule::Lookup { table } => table.iter().map(|e| e.value.clone()).collect(),
                Rule::Linear { .. } => [p.min, p.max].into_iter().flatten().map(|x| json!(x)).collect(),
            };
            for v in probes {
                let wire = p.encode(&v).map_err(|e| anyhow::anyhow!("{} {v}: {e:#}", p.name))?;
                assert!(p.decode(wire).is_some_and(|back| same(&back, &v)), "{} {v} -> {wire}", p.name);
                checked += 1;
            }
        }
        assert!(checked > 10_000, "{checked}");
        Ok(())
    }

    #[test]
    fn integers_follow_the_attribute_type() -> Result<()> {
        assert_eq!(number_bytes(0x21, 300.0)?, [0x2c, 0x01]);
        assert_eq!(number_bytes(0x29, -5.0)?, [0xfb, 0xff]);
        assert!(number_bytes(0x20, 256.0).is_err());
        assert!(number_bytes(0x28, 128.0).is_err());
        assert!(number_bytes(0x21, 1.5).is_err());
        assert_eq!(number_value(0x29, &[0xfb, 0xff]), Some(-5.0));
        assert_eq!(number_value(0x21, &[0x2c, 0x01]), Some(300.0));
        Ok(())
    }

    #[test]
    fn a_disagreement_between_sources_is_not_writable() -> Result<()> {
        let table = Table::builtin()?;
        let conflicted = table.parameters.iter().find(|p| p.conflict.is_some()).context("a conflict")?;
        assert!(!conflicted.writable);
        assert!(conflicted.encode(&json!(0)).is_err());
        Ok(())
    }
}
