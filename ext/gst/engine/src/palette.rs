//! The palette of a picture: its few most common color tones and how much of it each one has.
//!
//! The pixels are counted in `BINS` boxes of similar colors, and the boxes are grouped by k-medians in Oklab, where a
//! distance is what an eye sees. Lightness counts half: light and dark parts of one wall are one tone. A tone is the median
//! of its group, so the odd pixels at its edge do not make it muddy.
//!
//! What goes to lights must not jump about. So the groups of the picture before are tried first and kept while they are
//! about as good as new ones, and a tone keeps its place in the list while the others come and go. Another scene (`CUT`)
//! begins anew, the most common tone first.
//!
//! What is nearly black does not count, as a light has nothing to show for it, unless there is nothing else.

/// The most tones of one palette.
pub const COLORS_MAX: usize = 16;
/// 16 levels of each color.
const BINS: usize = 16 * 16 * 16;
/// A pixel is black when none of its colors is above this.
const DARK: f32 = 24.0;
/// The part of the picture that has to be brighter than that.
const LIT: f32 = 0.01;
const LIGHTNESS: f32 = 0.5;
/// Colors closer than this are one tone.
const SAME: f32 = 0.04;
/// Tones that have moved this far on average are those of another scene.
const CUT: f32 = 0.12;
/// New groups replace those of the picture before when they are this much closer to the pixels.
const BETTER: f32 = 0.8;
/// Rounds of one picture: the next one goes on from there.
const ROUNDS: usize = 6;

/// Oklab, with the lightness times `LIGHTNESS`.
type Lab = [f32; 3];

fn lab(rgb: [f32; 3]) -> Lab {
    let [r, g, b] = rgb.map(|v| {
        let v = v / 255.0;
        if v <= 0.040_45 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
    });
    let l = (0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b).cbrt();
    let m = (0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b).cbrt();
    let s = (0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b).cbrt();
    [
        LIGHTNESS * (0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s),
        1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    ]
}

fn rgb([l, a, b]: Lab) -> [f32; 3] {
    let l = l / LIGHTNESS;
    let cube = |v: f32| v * v * v;
    let (x, y, z) = (cube(l + 0.396_337_78 * a + 0.215_803_76 * b), cube(l - 0.105_561_346 * a - 0.063_854_17 * b), cube(l - 0.089_484_18 * a - 1.291_485_5 * b));
    [
        4.076_741_7 * x - 3.307_711_6 * y + 0.230_969_94 * z,
        -1.268_438 * x + 2.609_757_4 * y - 0.341_319_4 * z,
        -0.004_196_086_3 * x - 0.703_418_6 * y + 1.707_614_7 * z,
    ]
    .map(|v| {
        let v = v.clamp(0.0, 1.0);
        255.0 * if v <= 0.003_130_8 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
    })
}

fn apart(a: Lab, b: Lab) -> f32 {
    a.iter().zip(b).map(|(a, b)| (a - b) * (a - b)).sum::<f32>().sqrt()
}

/// The nearest of the tones: which one, and how far it is.
fn nearest(tones: &[Lab], at: Lab) -> (usize, f32) {
    tones.iter().enumerate().map(|(i, tone)| (i, apart(*tone, at))).fold((0, f32::INFINITY), |best, next| if next.1 < best.1 { next } else { best })
}

#[derive(Clone, Copy, Default)]
struct Bin {
    count: u32,
    sum: [u32; 3],
}

/// A box of similar colors: their average, and how many pixels.
type Point = (Lab, f32);

/// Tones and the weight of each, with how far the pixels are from them.
struct Groups {
    tones: Vec<Lab>,
    weights: Vec<f32>,
    error: f32,
}

/// Tones to begin with: the most common color, then again and again the one that the others miss most.
fn seeds(points: &[Point], most: usize) -> Vec<Lab> {
    let Some(first) = points.iter().max_by(|a, b| a.1.total_cmp(&b.1)) else { return Vec::new() };
    let mut tones = vec![first.0];
    let mut far: Vec<f32> = points.iter().map(|(at, _)| apart(*at, first.0)).collect();
    while tones.len() < most {
        let missed = |i: usize| if far[i] < SAME { 0.0 } else { points[i].1 * far[i] * far[i] };
        let Some(next) = (0..points.len()).max_by(|a, b| missed(*a).total_cmp(&missed(*b))).filter(|i| missed(*i) > 0.0) else { break };
        let tone = points[next].0;
        tones.push(tone);
        for (far, (at, _)) in far.iter_mut().zip(points) {
            *far = far.min(apart(*at, tone));
        }
    }
    tones
}

/// k-medians from `tones`: every point goes to its nearest tone, every tone to the median of its points, until none moves.
/// A tone that has lost its points goes.
fn settle(points: &[Point], mut tones: Vec<Lab>) -> Groups {
    let mut of = vec![usize::MAX; points.len()];
    let mut axis: Vec<(f32, f32)> = Vec::with_capacity(points.len());
    for round in 0..=ROUNDS {
        let mut weights = vec![0.0; tones.len()];
        let (mut error, mut moved) = (0.0, false);
        for ((at, weight), of) in points.iter().zip(&mut of) {
            let (to, far) = nearest(&tones, *at);
            moved |= *of != to;
            *of = to;
            weights[to] += weight;
            error += weight * far;
        }
        if !moved || round == ROUNDS {
            let kept: Vec<usize> = (0..tones.len()).filter(|i| weights[*i] > 0.0).collect();
            return Groups { tones: kept.iter().map(|i| tones[*i]).collect(), weights: kept.iter().map(|i| weights[*i]).collect(), error };
        }
        for (i, tone) in tones.iter_mut().enumerate().filter(|(i, _)| weights[*i] > 0.0) {
            for (k, value) in tone.iter_mut().enumerate() {
                axis.clear();
                axis.extend(points.iter().zip(&of).filter(|(_, of)| **of == i).map(|((at, weight), _)| (at[k], *weight)));
                axis.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
                *value = median(&axis, weights[i]);
            }
        }
    }
    unreachable!("the last round returns")
}

/// The middle of sorted values by weight, between the two where it falls on the border.
fn median(sorted: &[(f32, f32)], total: f32) -> f32 {
    let mut sum = 0.0;
    for (i, (value, weight)) in sorted.iter().enumerate() {
        sum += weight;
        if sum * 2.0 > total * 1.000_01 {
            return *value;
        }
        if sum * 2.0 >= total * 0.999_99 {
            return sorted.get(i + 1).map_or(*value, |next| (value + next.0) / 2.0);
        }
    }
    sorted.last().map_or(0.0, |last| last.0)
}

/// The palette of one area, from picture to picture.
pub struct Palette {
    bins: Vec<Bin>,
    /// The tone of each place in the list; None where the last picture had fewer.
    places: Vec<Option<Lab>>,
}

impl Palette {
    pub fn new(colors: usize) -> Self {
        Self { bins: vec![Bin::default(); BINS], places: vec![None; colors] }
    }

    /// How many tones it has.
    pub fn colors(&self) -> usize {
        self.places.len()
    }

    /// Counts a pixel of the next picture.
    pub fn add(&mut self, rgb: [u8; 3]) {
        let [r, g, b] = rgb.map(|v| usize::from(v >> 4));
        let bin = &mut self.bins[r << 8 | g << 4 | b];
        bin.count += 1;
        for (sum, v) in bin.sum.iter_mut().zip(rgb) {
            *sum += u32::from(v);
        }
    }

    /// The tones of the pixels counted, each as red, green, blue and its share of the picture, all 0 to 255. A place without
    /// a tone of its own repeats one of the others, the most common first, with a share of 0.
    pub fn take(&mut self, out: &mut Vec<f32>) {
        let mut all = 0.0;
        let mut points = Vec::new();
        for bin in self.bins.iter_mut().filter(|bin| bin.count > 0) {
            let count = bin.count as f32;
            let color = bin.sum.map(|sum| sum as f32 / count);
            all += count;
            if color.iter().any(|v| *v > DARK) {
                points.push((lab(color), count));
            }
            *bin = Bin::default();
        }
        let lit: f32 = points.iter().map(|(_, weight)| weight).sum();
        if lit <= all * LIT {
            self.places.fill(None);
            out.extend(std::iter::repeat_n([0.0, 0.0, 0.0, 255.0 / self.colors() as f32], self.colors()).flatten());
            return;
        }
        let shares = self.place(self.group(&points));
        let mut common: Vec<usize> = (0..self.colors()).filter(|i| shares[*i] > 0.0).collect();
        common.sort_by(|a, b| shares[*b].total_cmp(&shares[*a]));
        let mut others = common.iter().cycle();
        for (i, share) in shares.iter().enumerate() {
            let from = if *share > 0.0 { i } else { *others.next().expect("a lit picture has a tone") };
            out.extend(rgb(self.places[from].expect("it has a share")));
            out.push(255.0 * share / lit);
        }
    }

    /// The groups of the picture before where they still fit, else new ones.
    fn group(&self, points: &[Point]) -> Groups {
        let fresh = settle(points, seeds(points, self.colors()));
        let before: Vec<Lab> = self.places.iter().flatten().copied().collect();
        if before.is_empty() {
            return fresh;
        }
        let kept = settle(points, before);
        let lit: f32 = points.iter().map(|(_, weight)| weight).sum();
        if kept.error * BETTER <= fresh.error + lit * SAME / 8.0 { kept } else { fresh }
    }

    /// Gives every tone its place, the one of the nearest tone before it, and returns the weight that each place has.
    fn place(&mut self, Groups { tones, weights, .. }: Groups) -> Vec<f32> {
        let mut pairs: Vec<(f32, usize, usize)> = Vec::new();
        for (place, before) in self.places.iter().enumerate() {
            pairs.extend(before.iter().flat_map(|before| tones.iter().enumerate().map(move |(tone, at)| (apart(*before, *at), place, tone))));
        }
        pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut to: Vec<Option<usize>> = vec![None; tones.len()];
        let mut taken = vec![false; self.colors()];
        let (mut moved, mut weight) = (0.0, 0.0);
        for (far, place, tone) in pairs {
            if to[tone].is_none() && !taken[place] {
                (to[tone], taken[place]) = (Some(place), true);
                moved += far * weights[tone];
                weight += weights[tone];
            }
        }
        if moved >= CUT * weight {
            to.fill(None);
            taken.fill(false);
        }
        let mut order: Vec<usize> = (0..tones.len()).collect();
        order.sort_by(|a, b| weights[*b].total_cmp(&weights[*a]));
        let mut shares = vec![0.0; self.colors()];
        self.places.fill(None);
        for tone in order {
            let place = to[tone].unwrap_or_else(|| taken.iter().position(|taken| !taken).expect("as many places as tones"));
            taken[place] = true;
            self.places[place] = Some(tones[tone]);
            shares[place] = weights[tone];
        }
        shares
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A picture of colors, each as many pixels as it says.
    fn show(palette: &mut Palette, colors: &[([u8; 3], u32)]) -> Vec<[u8; 4]> {
        for (color, count) in colors {
            (0..*count).for_each(|_| palette.add(*color));
        }
        let mut out = Vec::new();
        palette.take(&mut out);
        assert_eq!(out.len(), 4 * palette.colors());
        out.chunks(4).map(|c| [c[0], c[1], c[2], c[3]].map(|v| v.round() as u8)).collect()
    }
    fn near(got: [u8; 4], want: [u8; 4]) -> bool {
        got.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 2)
    }
    /// A color and its shades: what a camera makes of one wall.
    fn shades([r, g, b]: [u8; 3], count: u32) -> Vec<([u8; 3], u32)> {
        (0..=20u8).map(|i| ([r, g, b].map(|v| v.saturating_sub(10).saturating_add(i)), count / 21 + u32::from(i == 10))).collect()
    }

    #[test]
    fn oklab_there_and_back() {
        for color in [[0.0, 0.0, 0.0], [255.0, 255.0, 255.0], [200.0, 30.0, 40.0], [1.0, 90.0, 250.0], [128.0, 128.0, 128.0]] {
            let back = rgb(lab(color));
            assert!(back.iter().zip(color).all(|(a, b)| (a - b).abs() < 0.3), "{color:?} became {back:?}");
        }
    }

    #[test]
    fn the_most_common_tones_come_first_with_their_shares() {
        let picture = [([200, 30, 40], 300), ([20, 60, 220], 600), ([240, 200, 40], 100)];
        let got = show(&mut Palette::new(3), &picture);
        for (got, want) in got.iter().zip([[20, 60, 220, 153], [200, 30, 40, 77], [240, 200, 40, 26]]) {
            assert!(near(*got, want), "{got:?}, not {want:?}");
        }
        let one = show(&mut Palette::new(1), &picture);
        assert!(one[0][2] > 150 && one[0][3] == 255, "one tone: the middle of the most, {one:?}");
    }

    #[test]
    fn shades_are_one_tone_and_a_small_other_color_is_its_own() {
        let picture = [shades([40, 90, 200], 2000), shades([150, 60, 50], 1500), vec![([230, 220, 30], 80)]].concat();
        let got = show(&mut Palette::new(3), &picture);
        assert!(near([got[0][0], got[0][1], got[0][2], 0], [40, 90, 200, 0]) && near([got[1][0], got[1][1], got[1][2], 0], [150, 60, 50, 0]), "{got:?}");
        assert!(near(got[2], [230, 220, 30, 6]), "{got:?}");
    }

    #[test]
    fn a_picture_of_fewer_tones_repeats_the_most_common_ones() {
        let got = show(&mut Palette::new(5), &[([200, 30, 40], 100), ([20, 60, 220], 300)]);
        assert_eq!(got.iter().map(|c| c[3]).collect::<Vec<_>>(), [191, 64, 0, 0, 0]);
        assert_eq!((got[2][..3].to_vec(), got[3][..3].to_vec(), got[4][..3].to_vec()), (got[0][..3].to_vec(), got[1][..3].to_vec(), got[0][..3].to_vec()));
    }

    #[test]
    fn black_does_not_count_unless_there_is_nothing_else() {
        let mut palette = Palette::new(2);
        let got = show(&mut palette, &[([4, 6, 10], 9000), ([200, 30, 40], 600), ([20, 60, 220], 400)]);
        assert!(near(got[0], [200, 30, 40, 153]) && near(got[1], [20, 60, 220, 102]), "{got:?}");
        assert_eq!(show(&mut palette, &[([4, 6, 10], 9000), ([200, 30, 40], 20)]), [[0, 0, 0, 128]; 2]);
    }

    #[test]
    fn a_tone_keeps_its_place_while_the_shares_change_and_another_scene_begins_anew() {
        let mut palette = Palette::new(3);
        let (red, blue, green) = ([200, 30, 40], [20, 60, 220], [30, 180, 60]);
        let first = show(&mut palette, &[(red, 500), (blue, 300), (green, 200)]);
        assert_eq!(first.iter().map(|c| c[0] > 100).collect::<Vec<_>>(), [true, false, false]);
        let turned = show(&mut palette, &[(red, 200), (blue, 500), (green, 300)]);
        assert!(near(turned[0], [200, 30, 40, 51]) && near(turned[1], [20, 60, 220, 128]) && near(turned[2], [30, 180, 60, 77]), "{turned:?}");
        // One goes and comes back: the others stay where they are.
        let without = show(&mut palette, &[(red, 500), (green, 500)]);
        assert!(near(without[0], [200, 30, 40, 128]) && without[1][3] == 0 && near(without[2], [30, 180, 60, 128]), "{without:?}");
        let again = show(&mut palette, &[(red, 300), (blue, 400), (green, 300)]);
        assert!(near(again[1], [20, 60, 220, 102]), "{again:?}");
        let cut = show(&mut palette, &[([250, 240, 90], 200), ([240, 120, 230], 700), ([90, 240, 250], 100)]);
        assert!(near(cut[0], [240, 120, 230, 179]) && near(cut[1], [250, 240, 90, 51]) && near(cut[2], [90, 240, 250, 26]), "{cut:?}");
    }

    #[test]
    fn noise_does_not_move_the_tones() {
        let mut palette = Palette::new(4);
        let mut seed = 7u32;
        let mut noise = |v: u8| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (i32::from(v) + (seed >> 24) as i32 % 31 - 15).clamp(0, 255) as u8
        };
        let mut before: Option<Vec<[u8; 4]>> = None;
        for frame in 0..40 {
            let picture: Vec<_> = [([120, 80, 60], 1500), ([60, 110, 70], 1200), ([70, 90, 160], 900), ([190, 170, 150], 400)]
                .into_iter()
                .flat_map(|(color, count)| (0..count).map(move |_| color))
                .map(|color: [u8; 3]| (color.map(&mut noise), 1))
                .collect();
            let got = show(&mut palette, &picture);
            if let Some(before) = &before {
                for (a, b) in got.iter().zip(before) {
                    assert!(a.iter().zip(b).all(|(a, b)| a.abs_diff(*b) <= 6), "frame {frame}: {b:?} became {a:?}");
                }
            }
            before = Some(got);
        }
    }

    /// `cargo test --release palette_cost -- --ignored --nocapture`
    #[test]
    #[ignore = "a measurement"]
    fn palette_cost() {
        let mut palette = Palette::new(8);
        let mut out = Vec::new();
        let start = std::time::Instant::now();
        let mut boxes = 0;
        for frame in 0..300u32 {
            for i in 0..4096u32 {
                let (x, y) = ((i % 64) as f32 / 64.0, (i / 64) as f32 / 64.0);
                let t = frame as f32 / 60.0;
                palette.add([(x * 6.0 + t).sin(), (y * 5.0 - t).cos(), (x * 3.0 + y * 4.0 + t).sin()].map(|v| (128.0 + 120.0 * v) as u8));
            }
            boxes = palette.bins.iter().filter(|bin| bin.count > 0).count();
            out.clear();
            palette.take(&mut out);
        }
        println!("{:.3} ms a frame of 4096 pixels in {boxes} boxes, 8 tones", start.elapsed().as_secs_f64() * 1000.0 / 300.0);
    }
}
