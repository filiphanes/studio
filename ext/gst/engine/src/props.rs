//! Property values from JSON (the props of a Producer, Channel or Consumer element). Each value is converted by the
//! property's GParamSpec, so the element's own type decides how a JSON value reads: booleans, numbers,
//! strings, enums by nick or number, flags as `"a+b"`, GstCaps and GstStructure from a string. An
//! object-valued property cannot come from JSON and is rejected, as is a property the element lacks.

use anyhow::{anyhow, bail};
use gst::glib;
use gst::prelude::*;
use gstreamer as gst;
use serde_json::Value as Json;

/// Sets one property of `element` from its JSON value. An error names the element and the property.
pub fn set_property(element: &gst::Element, name: &str, json: &Json) -> anyhow::Result<()> {
    let spec = element
        .find_property(name)
        .ok_or_else(|| anyhow!("{}: no property \"{name}\"", element.name()))?;
    let value = to_value(&spec, json).map_err(|err| anyhow!("{}.{name}: {err}", element.name()))?;
    element.set_property_from_value(name, &value);
    Ok(())
}

/// The GLib value of `json` under the type that `spec` declares.
pub fn to_value(spec: &glib::ParamSpec, json: &Json) -> anyhow::Result<glib::Value> {
    let ty = spec.value_type();
    if ty == glib::Type::BOOL {
        return Ok(expect(json.as_bool(), "a boolean")?.to_value());
    }
    if ty == glib::Type::STRING {
        return Ok(expect(json.as_str(), "a string")?.to_value());
    }
    if ty == gst::Caps::static_type() {
        let caps = expect(json.as_str(), "a caps string")?
            .parse::<gst::Caps>()
            .map_err(|err| anyhow!("invalid caps: {err}"))?;
        return Ok(caps.to_value());
    }
    if ty == gst::Structure::static_type() {
        let structure = expect(json.as_str(), "a structure string")?
            .parse::<gst::Structure>()
            .map_err(|err| anyhow!("invalid structure: {err}"))?;
        return Ok(structure.to_value());
    }
    if ty.is_a(glib::Type::ENUM) {
        return enum_value(ty, json);
    }
    if ty.is_a(glib::Type::FLAGS) {
        return flags_value(ty, json);
    }
    if ty.is_a(glib::Type::OBJECT) {
        bail!("object-valued properties cannot be set from JSON");
    }
    number_value(ty, json)
}

fn expect<T>(value: Option<T>, what: &str) -> anyhow::Result<T> {
    value.ok_or_else(|| anyhow!("expected {what}"))
}

/// A number of any GLib numeric type: the JSON number is read at its own width, then converted to the
/// property's type by GLib (integers and floats convert both ways; the element clamps what it cannot hold).
fn number_value(ty: glib::Type, json: &Json) -> anyhow::Result<glib::Value> {
    let number: glib::Value = if let Some(i) = json.as_i64() {
        i.to_value()
    } else if let Some(u) = json.as_u64() {
        u.to_value()
    } else if let Some(f) = json.as_f64() {
        f.to_value()
    } else {
        bail!("expected a number");
    };
    number
        .transform_with_type(ty)
        .map_err(|_| anyhow!("cannot set a {ty} property from {json}"))
}

/// An enum by its nick (`"smpte"`) or its number.
fn enum_value(ty: glib::Type, json: &Json) -> anyhow::Result<glib::Value> {
    let class = glib::EnumClass::with_type(ty).ok_or_else(|| anyhow!("{ty} is not an enum"))?;
    let number = match json {
        Json::String(nick) => class
            .value_by_nick(nick)
            .ok_or_else(|| anyhow!("no enum value \"{nick}\""))?
            .value(),
        Json::Number(n) => n
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .ok_or_else(|| anyhow!("{n} is not an enum number"))?,
        _ => bail!("expected an enum nick or number"),
    };
    class
        .to_value(number)
        .ok_or_else(|| anyhow!("no enum value {number}"))
}

/// Flags as `"a+b"` (nicks joined by `+`; the empty string is no flags), or as a number.
fn flags_value(ty: glib::Type, json: &Json) -> anyhow::Result<glib::Value> {
    let class =
        glib::FlagsClass::with_type(ty).ok_or_else(|| anyhow!("{ty} is not a flags type"))?;
    let bits = match json {
        Json::String(text) => {
            let mut bits = 0u32;
            for nick in text
                .split('+')
                .map(str::trim)
                .filter(|nick| !nick.is_empty())
            {
                bits |= class
                    .value_by_nick(nick)
                    .ok_or_else(|| anyhow!("no flag \"{nick}\""))?
                    .value();
            }
            bits
        }
        Json::Number(n) => n
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| anyhow!("{n} is not a flags number"))?,
        _ => bail!("expected flags as \"a+b\""),
    };
    // FlagsClass::to_value looks up one flag value, and for several bits it would return the first flag
    // set in them: the combined bits are converted as a uint instead, which GLib maps onto the flags type bit
    // for bit.
    bits.to_value()
        .transform_with_type(ty)
        .map_err(|_| anyhow!("cannot set the flags {bits}"))
}

#[cfg(test)]
#[path = "tests/props.rs"]
mod tests;
