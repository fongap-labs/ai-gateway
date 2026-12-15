use std::alloc::{alloc, dealloc, Layout};

/// Allocate a byte buffer inside the WASM linear memory for batch calls.
#[no_mangle]
pub extern "C" fn gateway_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    unsafe { alloc(Layout::from_size_align_unchecked(len, 1)) }
}

#[no_mangle]
pub extern "C" fn gateway_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe { dealloc(ptr, Layout::from_size_align_unchecked(len, 1)) }
}

const DONE_FRAME: &[u8] = b"[DONE]";

fn is_blank(line: &[u8]) -> bool {
    line.is_empty() || line == b"\r"
}

fn trim_cr(line: &[u8]) -> &[u8] {
    match line.last() {
        Some(b'\r') => &line[..line.len() - 1],
        _ => line,
    }
}

fn trim_ascii(mut value: &[u8]) -> &[u8] {
    while let [first, rest @ ..] = value {
        if first.is_ascii_whitespace() {
            value = rest;
        } else {
            break;
        }
    }
    while let [rest @ .., last] = value {
        if last.is_ascii_whitespace() {
            value = rest;
        } else {
            break;
        }
    }
    value
}

fn data_value(line: &[u8]) -> Option<&[u8]> {
    let rest = trim_cr(line).strip_prefix(b"data:")?;
    Some(rest.strip_prefix(b" ").unwrap_or(rest))
}

/// Scan complete SSE events in one batch call.
///
/// Writes `[start, end]` byte pairs for every complete event (blank-line
/// terminated) into `out`, up to `cap` pairs. Returns
/// `(count << 2) | (done << 1) | ascii` where `done` is set when a data line
/// equals `[DONE]` and `ascii` when every scanned byte is ASCII (the caller may
/// then treat byte offsets as string offsets). The trailing partial event is
/// not reported, so the caller keeps its remainder buffered.
#[no_mangle]
pub extern "C" fn gateway_sse_scan(ptr: *const u8, len: usize, out: *mut u32, cap: usize) -> u32 {
    if ptr.is_null() || out.is_null() || len == 0 || cap == 0 {
        return 0;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let out = unsafe { std::slice::from_raw_parts_mut(out, cap * 2) };
    let mut count = 0usize;
    let mut done = false;
    let mut ascii = true;
    let mut event_start = 0usize;
    let mut line_start = 0usize;
    for index in 0..bytes.len() {
        let byte = bytes[index];
        if byte >= 0x80 {
            ascii = false;
        }
        if byte != b'\n' {
            continue;
        }
        let line_end = index;
        let line = &bytes[line_start..line_end];
        if is_blank(line) {
            if line_start > event_start && count < cap {
                out[count * 2] = event_start as u32;
                out[count * 2 + 1] = (line_end + 1) as u32;
                count += 1;
            }
            event_start = line_end + 1;
        } else if let Some(value) = data_value(line) {
            if trim_ascii(value) == DONE_FRAME {
                done = true;
            }
        }
        line_start = index + 1;
    }
    ((count as u32) << 2) | (u32::from(done) << 1) | u32::from(ascii)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(input: &[u8]) -> (Vec<(usize, usize)>, bool) {
        let mut out = [0u32; 32];
        let packed = gateway_sse_scan(input.as_ptr(), input.len(), out.as_mut_ptr(), 16);
        let count = (packed >> 2) as usize;
        let done = packed & 2 == 2;
        let spans = (0..count).map(|i| (out[i * 2] as usize, out[i * 2 + 1] as usize)).collect();
        (spans, done)
    }

    #[test]
    fn complete_events_are_reported_with_done() {
        let input = b"event: message\ndata: {\"a\":1}\n\ndata: [DONE]\n\n";
        let (spans, done) = scan(input);
        assert_eq!(spans.len(), 2);
        assert!(done);
        assert_eq!(&input[spans[0].0..spans[0].1], b"event: message\ndata: {\"a\":1}\n\n");
        assert_eq!(&input[spans[1].0..spans[1].1], b"data: [DONE]\n\n");
    }

    #[test]
    fn partial_trailing_event_is_not_reported() {
        let input = b"data: one\n\ndata: two\n";
        let (spans, done) = scan(input);
        assert_eq!(spans.len(), 1);
        assert!(!done);
        assert_eq!(&input[spans[0].0..spans[0].1], b"data: one\n\n");
    }

    #[test]
    fn crlf_and_spacing_are_tolerated() {
        let input = b"data:  [DONE]\r\n\r\n";
        let (spans, done) = scan(input);
        assert_eq!(spans.len(), 1);
        assert!(done);
    }

    #[test]
    fn ascii_flag_reports_non_ascii_chunks() {
        let mut out = [0u32; 8];
        let ascii = b"data: plain\n\n";
        let packed = gateway_sse_scan(ascii.as_ptr(), ascii.len(), out.as_mut_ptr(), 4);
        assert_eq!(packed & 1, 1);
        let utf8 = "data: 你好\n\n".as_bytes();
        let packed = gateway_sse_scan(utf8.as_ptr(), utf8.len(), out.as_mut_ptr(), 4);
        assert_eq!(packed & 1, 0);
    }

    #[test]
    fn allocation_round_trips() {
        let buffer = gateway_alloc(16);
        assert!(!buffer.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(b"data: x\n\n".as_ptr(), buffer, 9);
        }
        let (spans, _) = scan(unsafe { std::slice::from_raw_parts(buffer, 9) });
        assert_eq!(spans, vec![(0, 9)]);
        gateway_free(buffer, 16);
    }
}
