//! The maker of a network card, from the first half of its MAC address.
//! The table comes from the public IEEE list; scripts/oui.mjs rebuilds it.

use std::collections::HashMap;
use std::sync::OnceLock;

/// One line per maker: "Name\tPREFIX PREFIX ...".
const TABLE: &str = include_str!("../../data/oui.txt");

fn index() -> &'static HashMap<u32, &'static str> {
    static INDEX: OnceLock<HashMap<u32, &'static str>> = OnceLock::new();
    INDEX.get_or_init(|| {
        let mut index = HashMap::with_capacity(48_000);
        for line in TABLE.lines() {
            let Some((name, prefixes)) = line.split_once('\t') else { continue };
            for prefix in prefixes.split(' ') {
                if let Ok(key) = u32::from_str_radix(prefix, 16) {
                    index.insert(key, name);
                }
            }
        }
        index
    })
}

/// None for unknown makers and for made-up (private) addresses.
pub fn vendor(mac: &[u8; 6]) -> Option<&'static str> {
    if super::is_private_mac(mac) {
        return None;
    }
    let key = u32::from(mac[0]) << 16 | u32::from(mac[1]) << 8 | u32::from(mac[2]);
    index().get(&key).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_well_known_makers() {
        assert_eq!(vendor(&[0x00, 0x03, 0x93, 1, 2, 3]), Some("Apple"));
        assert_eq!(vendor(&[0xB8, 0x27, 0xEB, 1, 2, 3]), Some("Raspberry Pi Foundation"));
        assert_eq!(vendor(&[0x02, 0x03, 0x93, 1, 2, 3]), None);
        assert!(index().len() > 30_000);
    }
}
