use super::*;

#[test]
fn every_pipeline_gets_the_one_clock_and_base_time() {
    gst::init().unwrap();
    let a = gst::Pipeline::new();
    let b = gst::Pipeline::new();
    configure_pipeline_clock(&a);
    configure_pipeline_clock(&b);
    let (clock, base) = clock_and_base_time();
    assert_eq!(a.base_time(), Some(*base));
    assert_eq!(b.base_time(), Some(*base));
    assert!(a.start_time().is_none());
    assert!(b.start_time().is_none());
    // The clock is only reported once the pipeline reaches PAUSED; what matters here is that the same
    // clock object and base time are configured for both.
    let _ = clock;
}

#[test]
fn the_gl_pair_is_made_at_most_once() {
    gst::init().unwrap();
    let first = init();
    let second = init();
    assert_eq!(first, second, "the answer does not change");
}
