// inline_code_yellow.wgsl — cairo-clock-footer v0.5.1 (contract 1.22, experimental)
//
// Recolors the glyphs of Markdown inline-code pills on the session timeline.
// rune-kit-core paints a pill as `code_bg = alpha(text_base, 0.08)` with its text in
// `roles.code`, which OpenCode leaves `None` (= text_base). This shader sees only pixels, so it
// recolors a pixel only when ALL of these hold, for one of up to two pill colors P:
//   1. the pixel lies on the color segment P -> text_base (a gray glyph pixel, incl. its
//      anti-aliased edge), and
//   2. scanning outward from it in at least two of the four directions, the first non-glyph
//      pixels are a run of at least `run_needed` consecutive pixels of exactly P.
// Rule 2's run is what keeps body text out: a single anti-aliased edge pixel of body text on
// bg_base can equal P by chance, but three in a row cannot (they keep fading toward bg_base).
// Recoloring keeps anti-aliasing: out = mix(P, gold, t), where t is the glyph coverage.
// If OpenCode ever honors roles.code, the glyphs stop being gray, rule 1 fails, and the shader
// turns itself into a pass-through.
//
// Every color is passed in by init.js from the active theme via u_rune.params:
//   0..2 bg_base   3..5 pill (assistant replies)   6..8 text_base   9..11 gold (markdown-code)
//   12 pill tolerance   13 glyph-line tolerance   14 scan length (points)   15 min coverage
//   16 run length (pixels)   17..19 second pill (user message bubbles)   20 second pill on (0/1)

fn p3(i: u32) -> vec3<f32> {
    return vec3<f32>(rune_param(i), rune_param(i + 1u), rune_param(i + 2u));
}

// What the user sees at uv, in sRGB 0..1: the premultiplied layer sample composited over bg_base
// in the window's blend space.
fn seen(uv: vec2<f32>, bg: vec3<f32>) -> vec3<f32> {
    let c = rune_sample(uv);
    if (u_rune.srgb_blend != 0u) {
        return clamp(c.rgb + bg * (1.0 - c.a), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    let bl = rune_srgb_to_linear(bg);
    return rune_linear_to_srgb(c.rgb + bl * (1.0 - c.a));
}

// Glyph coverage t in [0, 1] along pill -> text, or -1 when the color is off that segment.
fn coverage(s: vec3<f32>, pill: vec3<f32>, text: vec3<f32>, line_tol: f32, t_min: f32) -> f32 {
    let dir = text - pill;
    let l2 = max(dot(dir, dir), 1e-6);
    let d = s - pill;
    let t = dot(d, dir) / l2;
    let resid = length(d - dir * t);
    if (resid > line_tol || t < t_min || t > 1.2) {
        return -1.0;
    }
    return clamp(t, 0.0, 1.0);
}

// 1 when, walking from uv along dir_step, the glyph ends in a run of `need` pill pixels.
fn reaches_pill(uv: vec2<f32>, dir_step: vec2<f32>, n: i32, need: i32, bg: vec3<f32>,
                pill: vec3<f32>, text: vec3<f32>, pill_tol: f32, line_tol: f32) -> i32 {
    var run: i32 = 0;
    for (var k: i32 = 1; k <= n + need; k = k + 1) {
        let s = seen(uv + dir_step * f32(k), bg);
        if (length(s - pill) <= pill_tol) {
            run = run + 1;
            if (run >= need) {
                return 1;
            }
            continue;
        }
        if (run > 0) {
            return 0; // the pill-colored stretch was too short: an edge pixel, not a pill
        }
        if (k > n || coverage(s, pill, text, line_tol, 0.02) < 0.0) {
            return 0;
        }
    }
    return 0;
}

// Coverage t when the pixel at uv is a glyph pixel inside a pill of color `pill`, else -1.
fn glyph_in_pill(uv: vec2<f32>, s: vec3<f32>, bg: vec3<f32>, pill: vec3<f32>, text: vec3<f32>,
                 pill_tol: f32, line_tol: f32, t_min: f32, n: i32, need: i32) -> f32 {
    let t = coverage(s, pill, text, line_tol, t_min);
    if (t < 0.0) {
        return -1.0;
    }
    let px = vec2<f32>(1.0) / max(u_rune.pixel_size, vec2<f32>(1.0));
    var hits = 0;
    hits = hits + reaches_pill(uv, vec2<f32>(0.0, -px.y), n, need, bg, pill, text, pill_tol, line_tol);
    hits = hits + reaches_pill(uv, vec2<f32>(0.0, px.y), n, need, bg, pill, text, pill_tol, line_tol);
    if (hits < 2) {
        hits = hits + reaches_pill(uv, vec2<f32>(-px.x, 0.0), n, need, bg, pill, text, pill_tol, line_tol);
    }
    if (hits < 2) {
        hits = hits + reaches_pill(uv, vec2<f32>(px.x, 0.0), n, need, bg, pill, text, pill_tol, line_tol);
    }
    if (hits < 2) {
        return -1.0;
    }
    return t;
}

@fragment
fn fs_main(in: RuneShaderIn) -> @location(0) vec4<f32> {
    let src = rune_sample(in.uv);
    if (u_rune.param_count < 21u) {
        return src;
    }
    let bg = p3(0u);
    let pill = p3(3u);
    let text = p3(6u);
    let gold = p3(9u);
    let pill_tol = rune_param(12u);
    let line_tol = rune_param(13u);
    let scan_pts = rune_param(14u);
    let t_min = rune_param(15u);
    let need = clamp(i32(round(rune_param(16u))), 1, 8);
    let pill2 = p3(17u);
    let pill2_on = rune_param(20u) > 0.5;

    let s = seen(in.uv, bg);
    let n = clamp(i32(ceil(scan_pts * max(u_rune.scale, 1.0))), 2, 48);

    let t1 = glyph_in_pill(in.uv, s, bg, pill, text, pill_tol, line_tol, t_min, n, need);
    if (t1 >= 0.0) {
        return rune_from_srgb(vec4<f32>(mix(pill, gold, t1), 1.0));
    }
    if (pill2_on) {
        let t2 = glyph_in_pill(in.uv, s, bg, pill2, text, pill_tol, line_tol, t_min, n, need);
        if (t2 >= 0.0) {
            return rune_from_srgb(vec4<f32>(mix(pill2, gold, t2), 1.0));
        }
    }
    return src;
}
