//! Chromium's pictures have premultiplied alpha; the mixer blends straight alpha, as every other source has it.

/// Copies BGRA pixels with their colour divided by their alpha. Most pixels of a graphic are clear or solid and are
/// copied as they are.
pub fn straighten(from: &[u8], to: &mut Vec<u8>) {
    to.resize(from.len(), 0);
    for (from, to) in from.as_chunks::<4>().0.iter().zip(to.as_chunks_mut::<4>().0) {
        *to = match from[3] {
            0 | 255 => *from,
            alpha => {
                let scale = SCALE[alpha as usize];
                let colour = |c: u8| ((c as u32 * scale + (1 << 15)) >> 16).min(255) as u8;
                [colour(from[0]), colour(from[1]), colour(from[2]), alpha]
            }
        };
    }
}

/// 255 / alpha, as 16.16 fixed point.
const SCALE: [u32; 256] = {
    let mut scale = [0; 256];
    let mut alpha = 1;
    while alpha < 256 {
        scale[alpha] = ((255 << 16) + alpha as u32 / 2) / alpha as u32;
        alpha += 1;
    }
    scale
};

#[cfg(test)]
mod tests {
    use super::straighten;

    #[test]
    fn clear_and_solid_pixels_are_unchanged_and_the_rest_get_their_colour_back() {
        let mut out = Vec::new();
        straighten(&[0, 0, 0, 0, 10, 20, 30, 255, 128, 64, 0, 128, 1, 0, 1, 1], &mut out);
        assert_eq!(out, [0, 0, 0, 0, 10, 20, 30, 255, 255, 128, 0, 128, 255, 0, 255, 1]);
    }

    #[test]
    fn every_colour_comes_back_within_what_eight_bits_kept() {
        for alpha in 1..=255u32 {
            for colour in 0..=255u32 {
                let kept = (colour * alpha + 127) / 255;
                let mut out = Vec::new();
                straighten(&[kept as u8, 0, 0, alpha as u8], &mut out);
                let error = (out[0] as u32).abs_diff(colour);
                assert!(error <= 255_u32.div_ceil(2 * alpha), "alpha {alpha}, colour {colour}: {}", out[0]);
            }
        }
    }
}
