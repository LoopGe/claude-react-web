// Minimal RGBA PNG encoder for the icon extractor (zero dependencies).
//
// Icons are tiny (32×32 or 48×48 = 4–9 KB raw), so a single uncompressed
// zlib stream (stored deflate blocks) is plenty and keeps the addon free of
// a compression crate. The output is a standard 8-bit RGBA non-interlaced
// PNG: signature, IHDR, one IDAT (zlib header + stored blocks + Adler-32),
// IEND. All chunks carry CRC-32.

/// Encode top-down tightly packed RGBA bytes (`width * height * 4`) as PNG.
pub fn encode_rgba(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    debug_assert_eq!(rgba.len(), width as usize * height as usize * 4);
    let stride = width as usize * 4;
    let mut raw = Vec::with_capacity((stride + 1) * height as usize);
    for row in 0..height as usize {
        raw.push(0); // filter type 0 (None)
        raw.extend_from_slice(&rgba[row * stride..(row + 1) * stride]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + raw.len() / 65535 * 5 + 16);
    zlib.push(0x78); // CMF: deflate, 32 KiB window
    zlib.push(0x01); // FLG: no dict, fastest; (0x7801 % 31 == 0)
    if raw.is_empty() {
        // One empty final stored block.
        zlib.extend_from_slice(&[1, 0, 0, 0xff, 0xff]);
    } else {
        let mut offset = 0;
        while offset < raw.len() {
            let len = (raw.len() - offset).min(65535);
            let final_block = offset + len == raw.len();
            zlib.push(if final_block { 1 } else { 0 });
            let len16 = len as u16;
            zlib.extend_from_slice(&len16.to_le_bytes());
            zlib.extend_from_slice(&(!len16).to_le_bytes());
            zlib.extend_from_slice(&raw[offset..offset + len]);
            offset += len;
        }
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut out = Vec::with_capacity(8 + 25 + 12 + zlib.len() + 12);
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA, no interlace
    write_chunk(&mut out, b"IHDR", &ihdr);
    write_chunk(&mut out, b"IDAT", &zlib);
    write_chunk(&mut out, b"IEND", &[]);
    out
}

fn write_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in bytes {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn adler32(bytes: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in bytes {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_checksums() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(adler32(b"Wikipedia"), 0x11e6_0398);
    }

    #[test]
    fn encodes_signature_chunks_and_dimensions() {
        let rgba = [255u8, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 9, 8, 7, 6];
        let png = encode_rgba(2, 2, &rgba);
        assert_eq!(&png[..8], &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 2);
        assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), 2);
        assert_eq!(&png[24..29], &[8, 6, 0, 0, 0]);
        let idat = png.windows(4).position(|w| w == b"IDAT").unwrap();
        // IDAT: 2-byte zlib header + 5-byte stored block header + 18 raw
        // bytes (2 rows × (1 filter + 8 RGBA)) + 4-byte Adler-32.
        assert_eq!(&png[idat - 4..idat], &29u32.to_be_bytes());
        assert_eq!(png[idat + 4], 0x78);
        assert_eq!(png[idat + 6], 0x01); // final stored block
        assert_eq!(u16::from_le_bytes([png[idat + 7], png[idat + 8]]), 18);
        assert_eq!(png[png.len() - 8..png.len() - 4], *b"IEND");
    }

    #[test]
    fn splits_large_images_into_stored_blocks() {
        // 200×200 RGBA raw stream > 65535 bytes → at least two stored blocks.
        let rgba = vec![7u8; 200 * 200 * 4];
        let png = encode_rgba(200, 200, &rgba);
        let idat = png.windows(4).position(|w| w == b"IDAT").unwrap();
        let len = u32::from_be_bytes(png[idat - 4..idat].try_into().unwrap()) as usize;
        let zlib = &png[idat + 4..idat + 4 + len];
        assert_eq!(zlib[0], 0x78);
        // First block non-final (0x00), second final (0x01).
        assert_eq!(zlib[2] & 1, 0);
        let first_len = u16::from_le_bytes([zlib[3], zlib[4]]) as usize;
        assert_eq!(first_len, 65535);
        assert_eq!(zlib[5 + first_len] & 1, 1);
    }
}
