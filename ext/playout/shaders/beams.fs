/*{
  "DESCRIPTION": "Beams of light that turn around a point",
  "CREDIT": "Studio Hub",
  "ISFVSN": "2",
  "CATEGORIES": ["Generator"],
  "INPUTS": [
    { "NAME": "tint", "LABEL": "Color", "TYPE": "color", "DEFAULT": [1.0, 0.78, 0.45, 1.0] },
    { "NAME": "center", "LABEL": "Center", "TYPE": "point2D", "MIN": [0.0, 0.0], "MAX": [1.0, 1.0], "DEFAULT": [0.5, 1.0] },
    { "NAME": "beams", "LABEL": "Beams", "TYPE": "long", "MIN": 1, "MAX": 40, "DEFAULT": 12 },
    { "NAME": "speed", "LABEL": "Speed", "TYPE": "float", "MIN": -2.0, "MAX": 2.0, "DEFAULT": 0.2 },
    { "NAME": "softness", "LABEL": "Softness", "TYPE": "float", "MIN": 0.01, "MAX": 1.0, "DEFAULT": 0.6 },
    { "NAME": "reach", "LABEL": "Reach", "TYPE": "float", "MIN": 0.1, "MAX": 3.0, "DEFAULT": 1.4 },
    { "NAME": "seeThrough", "LABEL": "Transparent background", "TYPE": "bool", "DEFAULT": false }
  ]
}*/

void main() {
  vec2 p = (isf_FragNormCoord - center) * vec2(RENDERSIZE.x / RENDERSIZE.y, 1.0);
  float angle = atan(p.y, p.x);
  float wave = 0.5 + 0.5 * cos(angle * float(beams) + TIME * speed * 6.2831853);
  // A second, slower set keeps the beams from looking like a wheel.
  float other = 0.5 + 0.5 * cos(angle * float(beams + 3) - TIME * speed * 3.7);
  float beam = smoothstep(1.0 - softness, 1.0, wave) * (0.55 + 0.45 * other);
  float light = beam * clamp(1.0 - length(p) / reach, 0.0, 1.0);
  gl_FragColor = seeThrough ? vec4(tint.rgb, tint.a * light) : vec4(tint.rgb * light, 1.0);
}
