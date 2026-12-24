/// Incremental UTF-8 decoder preserving multibyte sequences split across reads.
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid > 0 {
                        out.push_str(std::str::from_utf8(&self.pending[..valid]).unwrap_or(""));
                    }
                    match err.error_len() {
                        Some(invalid) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + invalid);
                        }
                        None => {
                            // Incomplete trailing sequence: keep it for the next read.
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    pub fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_split_multibyte_sequences() {
        let bytes = "a中🙂b".as_bytes();
        let mut stream = Utf8Stream::new();
        let mut out = String::new();
        for chunk in bytes.chunks(1) {
            out.push_str(&stream.push(chunk));
        }
        out.push_str(&stream.finish());
        assert_eq!(out, "a中🙂b");
    }

    #[test]
    fn replaces_invalid_bytes_and_flushes_tail() {
        let mut stream = Utf8Stream::new();
        let mut out = stream.push(&[b'o', b'k', 0xff, b'x']);
        out.push_str(&stream.finish());
        assert_eq!(out, "ok\u{FFFD}x");

        let mut partial = Utf8Stream::new();
        let first = partial.push(&[0xe4, 0xb8]);
        assert_eq!(first, "");
        assert_eq!(partial.finish(), "\u{FFFD}");
    }
}
