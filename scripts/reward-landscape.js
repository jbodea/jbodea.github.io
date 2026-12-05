// scripts/reward-landscape.js — Reward landscape behind the whole page.
//
// A relief map of a slowly shifting "reward" surface, lit from above. Each dot is an agent
// doing noisy gradient ascent on it: it starts at the foot of a hill, climbs to a summit, then
// starts over. The line behind a dot is the path it has just taken, and summits send a ripple
// down their contours as agents arrive. The mouse pointer adds a hill of its own, and a click
// on empty space pins a peak for a while.
//
// The map is as tall as the page and scrolls with it, but the canvas is only as big as the
// window: each frame it draws the stretch of the map that is on screen, and only the agents on
// or near that stretch are kept going.
//
// Plain WebGL2, no libraries. The canvas stays hidden until its first frame is drawn, so
// without WebGL2 the page looks exactly as it did before.
(function () {
  'use strict';

  const canvas = document.querySelector('.reward-landscape');
  const hero = document.querySelector('.hero');
  if (!canvas || !hero) return;

  const gl = canvas.getContext('webgl2', {
    antialias: false, depth: false, stencil: false, powerPreference: 'low-power'
  });
  if (!gl) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const MAX_TERRAIN = 44;       // hills in play at once; the ones far from the window are left out
  const MAX_PINS = 6;           // pinned peaks kept at once, counting ones that are sinking
  const MAX_BUMPS = MAX_TERRAIN + 1 + MAX_PINS;
  const MAX_RIPPLES = 12;       // ripples running at once
  const MAX_PINGS = 4;          // rings from clicks running at once
  const MAX_AGENTS = 480;

  const INTERVAL = 0.065;       // height between neighbouring contour lines
  const LAYER = 3;              // every third line is the edge of a layer of the relief
  const DATUM = -INTERVAL * LAYER / 2;   // height of one layer edge, which puts flat ground midway between two
  const REACH = 20;             // a hill is left out of the sum where it has fallen to e^(-REACH/2) of its height
  const CELL = 4;               // px between the points where the surface is worked out for drawing
  const BAND = 260;             // agents are kept going this far above and below the window
  const RISE_TIME = 2.4;        // seconds the hills take to reach full height when first shown

  const SLOPE_FULL_SPEED = 0.0004;      // slope (height per px) at which an agent nears its top speed
  const SLOPE_WORTH_CLIMBING = 0.0006;  // agents start where the ground rises at least this much
  const SLOPE_ARRIVED = 0.0003;         // flatter than this, with lower ground all round, is a summit
  const SUMMIT_HEIGHT = 0.3;            // only summits at least this high send out ripples

  const TRAIL = 34;             // points remembered per agent
  const TRAIL_STEP = 1 / 24;    // seconds between them
  const PIN_RADIUS = 72;        // width of a pinned peak, px
  const CALLED = 14;            // agents a click calls over to the new peak
  const PING_LIFE = 1.3;        // seconds the ring from a click lasts
  const RIPPLE_LIFE = 1.7;      // seconds a ripple lasts
  const RIPPLE_SPEED = 2.6;     // contour levels it sinks through per second
  const RIPPLE_GAP = 1.3;       // a summit waits this long between ripples

  // ── Shaders ────────────────────────────────────────────────────────────────
  // Positions are in CSS px measured from the top left of the page, not of the window.

  // Shared by every shader: where the window is, the two blues, and the fade that keeps the
  // map quiet where there is something to read.
  const COMMON = `
    uniform vec2 uSize;                 // window size in CSS px
    uniform float uDpr;
    uniform float uScroll;              // how far down the page the top of the window is
    uniform vec4 uQuiet;                // centre and radii of the area behind the hero text
    uniform vec3 uColumn;               // left and right edges of the content column, and where it starts
    const vec3 INK = vec3(23.0, 114.0, 208.0) / 255.0;   // #1772d0, the site's blue
    const vec3 DEEP = vec3(11.0, 72.0, 146.0) / 255.0;   // a shade of it, for shadows and lines in shadow
    const float INTERVAL = ${INTERVAL.toFixed(4)};
    const float DATUM = ${DATUM.toFixed(4)};
    const float CELL = ${CELL.toFixed(1)};

    // 1 on open ground, falling to \`least\` behind the hero text and behind the column of
    // headings and captions below it.
    float quietFade(vec2 p, float least) {
      float aroundText = smoothstep(0.6, 1.25, length((p - uQuiet.xy) / uQuiet.zw));
      float besideColumn = smoothstep(0.0, 70.0, max(uColumn.x - p.x, p.x - uColumn.y));
      float aboveColumn = 1.0 - smoothstep(uColumn.z - 60.0, uColumn.z, p.y);
      return mix(least, 1.0, min(aroundText, max(besideColumn, aboveColumn)));
    }`;

  // The surface itself. Must stay in step with sampleSurface() in the JavaScript below.
  const SURFACE = `
    uniform int uCount;
    uniform vec4 uBumpA[${MAX_BUMPS}];     // centre x, centre y, amplitude
    uniform vec4 uBumpB[${MAX_BUMPS}];     // 1/sx, 1/sy, cos(rot), sin(rot)
    uniform vec4 uWave[3];                 // kx, ky, phase, amplitude

    // Height in .x, slope in .yz (height per px).
    vec3 surface(vec2 p) {
      float h = 0.0;
      vec2 g = vec2(0.0);
      for (int i = 0; i < uCount; i++) {
        vec4 a = uBumpA[i];
        vec4 b = uBumpB[i];
        vec2 d = p - a.xy;
        vec2 q = vec2(d.x * b.z + d.y * b.w, d.y * b.z - d.x * b.w) * b.xy;
        float r2 = dot(q, q);
        if (r2 > ${REACH.toFixed(1)}) continue;
        float e = a.z * exp(-0.5 * r2);
        vec2 r = q * b.xy;
        h += e;
        g -= e * vec2(r.x * b.z - r.y * b.w, r.x * b.w + r.y * b.z);
      }
      for (int j = 0; j < 3; j++) {
        float phase = dot(uWave[j].xy, p) + uWave[j].z;
        h += uWave[j].w * sin(phase);
        g += uWave[j].w * cos(phase) * uWave[j].xy;
      }
      return vec3(h, g);
    }`;

  const FULLSCREEN_VS = `#version 300 es
    void main() {
      vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
    }`;

  // Works the surface out on a coarse grid, one point every CELL px across the window, into a
  // small texture. The relief shader then reads the surface from that, blended smoothly between
  // the points, rather than summing every hill for every pixel. That is far less work, and on
  // hills this smooth a contour lands within a fraction of a pixel of its true place everywhere
  // but on the flat top of a summit, where a line has no firm place anyway. A level is stored
  // as its whole part and its fraction, which 16-bit floats can each hold precisely.
  const TERRAIN_FS = `#version 300 es
    precision highp float;
    ${COMMON}
    ${SURFACE}
    out vec4 outTerrain;
    void main() {
      vec3 s = surface((gl_FragCoord.xy - 0.5) * CELL + vec2(0.0, uScroll));
      float level = (s.x - DATUM) / INTERVAL;
      outTerrain = vec4(floor(level), fract(level), s.yz / INTERVAL);
    }`;

  // Draws the relief: a tint that deepens with height, shading from the light, a soft shadow
  // under each layer edge, the contour lines, and any ripples. It takes the surface from the
  // coarse texture where the browser can make one, and works it out directly where it cannot.
  function reliefShader(fromTexture) {
    return `#version 300 es
    precision highp float;
    ${COMMON}
    ${fromTexture ? 'uniform highp sampler2D uTerrain;' : SURFACE}
    uniform int uRipples;
    uniform vec4 uRipple[${MAX_RIPPLES}];  // centre x, centre y, the level it has sunk to, strength
    uniform int uPings;
    uniform vec4 uPing[${MAX_PINGS}];      // centre x, centre y, radius, strength
    out vec4 outColor;

    const float LAYER = ${LAYER.toFixed(1)};
    // Toward the light: from up the page and a little to the left, and out toward the viewer.
    // The page's own drop shadows fall downward, so the relief is lit to match.
    const vec3 LIGHT = normalize(vec3(-0.32, -0.80, 0.62));
    const vec2 LIGHT_ACROSS = normalize(LIGHT.xy);    // the same direction flattened onto the page
    const float RELIEF = 430.0;            // how tall the hills are taken to be when lighting them
    const float SHADOW = 15.0;             // px that the shadow of a layer edge reaches

    // Contour level in .x (lines sit on whole numbers) and its slope in .yz (levels per px),
    // at a point given in px from the top left of the window.
    vec3 terrainAt(vec2 view) {
      ${fromTexture ? `
      vec4 t = texture(uTerrain, (view / CELL + 0.5) / vec2(textureSize(uTerrain, 0)));
      return vec3(t.r + t.g, t.ba);` : `
      vec3 s = surface(view + vec2(0.0, uScroll));
      return vec3((s.x - DATUM) / INTERVAL, s.yz / INTERVAL);`}
    }

    // Lays a colour at the given opacity over what is already there.
    vec4 over(vec3 color, float alpha, vec4 under) {
      return vec4(color * alpha, alpha) + under * (1.0 - alpha);
    }

    void main() {
      vec2 view = vec2(gl_FragCoord.x, uSize.y * uDpr - gl_FragCoord.y) / uDpr;
      vec2 p = view + vec2(0.0, uScroll);
      vec3 terrain = terrainAt(view);
      float level = terrain.x;
      vec2 grad = terrain.yz;
      float steep = length(grad);
      float spacing = 1.0 / max(steep, 1e-5);     // px from one line to the next
      float calm = quietFade(p, 0.30);

      // Each layer up is tinted a little deeper.
      float layer = level / LAYER;
      float within = fract(layer);
      float edgeBlur = steep / (LAYER * uDpr);
      float tier = floor(layer) + smoothstep(1.0 - edgeBlur, 1.0, within);
      float wash = clamp(0.010 + 0.024 * tier, 0.0, 0.16);
      vec4 color = vec4(INK * wash, wash);

      // Slopes turned away from the light are shaded, and slopes facing it are brightened.
      vec3 normal = normalize(vec3(-grad * INTERVAL * RELIEF, 1.0));
      float lit = dot(normal, LIGHT) - LIGHT.z;
      color = over(DEEP, clamp(-lit, 0.0, 1.0) * 0.34 * mix(0.5, 1.0, calm), color);
      color = over(vec3(1.0), clamp(lit, 0.0, 1.0) * 0.85, color);

      // A layer edge between this point and the light drops a soft shadow here. How far away
      // that edge is gets estimated from the slope at this point alone, which is close enough
      // on hills this smooth.
      float climb = dot(grad, LIGHT_ACROSS) / LAYER;       // layers gained per px walked toward the light
      float reach = (1.0 - within) / max(climb, 1e-6);
      float dropped = climb > 0.0 ? clamp(1.0 - reach / SHADOW, 0.0, 1.0) : 0.0;
      color = over(DEEP, dropped * dropped * 0.30 * calm, color);

      // Contour lines: heavier at layer edges, heavier and darker in shadow, and fading out
      // where the ground is too flat for a line to mean much.
      float facing = -dot(grad, LIGHT_ACROSS) / max(steep, 1e-5);     // 1 toward the light, -1 away
      float shade = clamp(-facing, 0.0, 1.0);
      float weight = mix(0.85, 1.15, shade);
      float dFine = abs(fract(level - 0.5) - 0.5) * spacing;
      float dEdge = abs(fract(layer - 0.5) - 0.5) * LAYER * spacing;
      float fine = clamp((0.45 * weight - dFine) * uDpr + 0.5, 0.0, 1.0);
      float edge = clamp((0.75 * weight - dEdge) * uDpr + 0.5, 0.0, 1.0);
      float steepEnough = smoothstep(0.0008, 0.0030, steep);
      float lines = max(fine * mix(0.14, 0.26, shade), edge * mix(0.32, 0.62, shade));
      color = over(mix(INK, DEEP, shade), lines * steepEnough * calm, color);

      // A ripple is a band of light, with a line at its crest, lying along one contour level
      // near where an agent arrived. The level sinks, so the band runs down the hill.
      float glow = 0.0;
      float crest = 0.0;
      for (int i = 0; i < uRipples; i++) {
        vec4 r = uRipple[i];
        vec2 d = p - r.xy;
        float nearby = max(0.0, 1.0 - dot(d, d) / (200.0 * 200.0));
        float off = abs(level - r.z) * spacing;      // px from the ripple
        float band = max(0.0, 1.0 - off / 10.0);
        glow += r.w * nearby * nearby * band * band;
        crest += r.w * nearby * nearby * clamp((0.7 - off) * uDpr + 0.5, 0.0, 1.0);
      }
      // The ring a click sends out is drawn the same way, but as a plain circle.
      for (int i = 0; i < uPings; i++) {
        vec4 r = uPing[i];
        float off = abs(length(p - r.xy) - r.z);
        float band = max(0.0, 1.0 - off / 12.0);
        glow += r.w * band * band;
        crest += r.w * clamp((0.9 - off) * uDpr + 0.5, 0.0, 1.0);
      }
      color = over(vec3(1.0), clamp(glow, 0.0, 1.0) * 0.75 * calm, color);
      color = over(INK, clamp(crest, 0.0, 1.0) * 0.6 * calm, color);

      // A little noise hides the banding that gradients this faint would otherwise show.
      float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
      color += grain / 255.0 * step(0.002, color.a);
      outColor = max(color, 0.0);
    }`;
  }

  // An agent's trail: a ribbon that narrows and fades toward its tail.
  const TRAIL_VS = `#version 300 es
    ${COMMON}
    layout(location = 0) in vec2 aPos;     // already pushed out to the ribbon's edge
    layout(location = 1) in vec3 aEdge;    // px from the centre line, half width in px, opacity
    out vec3 vEdge;
    void main() {
      vec2 clip = (aPos - vec2(0.0, uScroll)) / uSize * 2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
      vEdge = vec3(aEdge.xy, aEdge.z * quietFade(aPos, 0.4));
    }`;

  const TRAIL_FS = `#version 300 es
    precision highp float;
    ${COMMON}
    in vec3 vEdge;
    out vec4 outColor;
    void main() {
      float alpha = vEdge.z * clamp((vEdge.y - abs(vEdge.x)) * uDpr + 0.5, 0.0, 1.0);
      outColor = vec4(INK * alpha, alpha);
    }`;

  // The agents themselves: one small disc each, drawn as a quad.
  const DOT_VS = `#version 300 es
    ${COMMON}
    layout(location = 0) in vec4 aDot;     // centre x, centre y, radius in px, opacity
    out vec2 vOffset;
    out vec2 vDot;
    void main() {
      vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2.0 - 1.0;
      vOffset = corner * (aDot.z + 1.0);
      vDot = vec2(aDot.z, aDot.w * quietFade(aDot.xy, 0.4));
      vec2 clip = (aDot.xy + vOffset - vec2(0.0, uScroll)) / uSize * 2.0 - 1.0;
      gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    }`;

  const DOT_FS = `#version 300 es
    precision highp float;
    ${COMMON}
    in vec2 vOffset;
    in vec2 vDot;
    out vec4 outColor;
    void main() {
      float alpha = vDot.y * clamp((vDot.x - length(vOffset)) * uDpr + 0.5, 0.0, 1.0);
      outColor = vec4(INK * alpha, alpha);
    }`;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function link(vertexSource, fragmentSource) {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program: program, uniforms: uniforms };
  }

  let terrain, relief, trails, dots, trailVao, trailBuffer, dotVao, dotBuffer;
  let coarse = null;   // the coarse terrain texture and its framebuffer, where the browser allows one

  function setupGl() {
    // Drawing into a float texture is an extension, if a near-universal one.
    coarse = null;
    if (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')) {
      const texture = gl.createTexture();
      const framebuffer = gl.createFramebuffer();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 2, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        coarse = { texture: texture, framebuffer: framebuffer, width: 2, height: 2 };
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    terrain = coarse ? link(FULLSCREEN_VS, TERRAIN_FS) : null;
    relief = link(FULLSCREEN_VS, reliefShader(!!coarse));
    trails = link(TRAIL_VS, TRAIL_FS);
    dots = link(DOT_VS, DOT_FS);

    // Each trail is a strip of quads, two vertices per point; the list that joins them up
    // never changes.
    const indices = new Uint32Array(MAX_AGENTS * TRAIL * 6);
    for (let i = 0, o = 0; i < MAX_AGENTS; i++) {
      for (let j = 0; j < TRAIL; j++) {
        const v = (i * TRAIL_POINTS + j) * 2;
        indices[o++] = v; indices[o++] = v + 1; indices[o++] = v + 2;
        indices[o++] = v + 2; indices[o++] = v + 1; indices[o++] = v + 3;
      }
    }
    trailVao = gl.createVertexArray();
    trailBuffer = gl.createBuffer();
    gl.bindVertexArray(trailVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, trailBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, trailData.byteLength, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);

    dotVao = gl.createVertexArray();
    dotBuffer = gl.createBuffer();
    gl.bindVertexArray(dotVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, dotBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, dotData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0);
    gl.vertexAttribDivisor(0, 1);   // one disc per agent
    gl.bindVertexArray(null);

    sizeCoarse();
  }

  // The coarse texture has a point at each corner of every CELL-px square of the window.
  function sizeCoarse() {
    if (!coarse || !W) return;
    coarse.width = Math.ceil(W / CELL) + 2;
    coarse.height = Math.ceil(VH / CELL) + 2;
    gl.bindTexture(gl.TEXTURE_2D, coarse.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, coarse.width, coarse.height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  }

  // ── Surface ────────────────────────────────────────────────────────────────
  // The surface is a sum of elliptical Gaussian bumps plus three long, slow plane waves.
  // The shaders draw it and the agents climb it, both from these same arrays.

  let W = 0, VH = 0, P = 0, dpr = 1;         // window width and height, page height, pixel density
  let scroll = 0;                            // how far down the page the top of the window is
  let bandTop = 0, bandBottom = 0;           // the stretch of the page that is kept going
  let heroBottom = 0;
  let stacked = false;                       // photo above the text, as on a phone
  let crowded = false;                       // the content fills the window, leaving no margins for hills
  const textBox = { x: 0, y: 0, w: 0, h: 0 };
  const quiet = new Float32Array(4);
  const column = new Float32Array(3);
  let time = Math.random() * 600;
  let risingFrom = Infinity;                 // when the hills began to rise; set on the first frame
  let grown = 1;                             // how much of their full height the hills have reached

  let hills = [];
  const bumpA = new Float32Array(MAX_BUMPS * 4);
  const bumpB = new Float32Array(MAX_BUMPS * 4);
  const waves = new Float32Array(12);
  let bumpCount = 0;

  // Kept low enough that the waves alone never lift flat ground over a layer edge.
  const WAVES = [
    { angle: 0.6, length: 860, speed: 0.050, amp: 0.034 },
    { angle: 2.3, length: 610, speed: -0.070, amp: 0.029 },
    { angle: 4.1, length: 740, speed: 0.085, amp: 0.024 }
  ];

  // The hills stand where there is nothing to read, and the ground under the text is left flat.
  //
  // Side by side (text left, photo right), that means the margins either side of the content
  // column, and a wider window simply shows more of them. Around the hero the hills are placed
  // by hand. Each row: x in px from the column's centre line, y as a fraction of the hero's
  // height, amplitude, sx, sy in px, rotation, and whether the hill belongs to the two ranges
  // nearest the column, which are kept partly in view however narrow the window gets.
  const HERO_HILLS = [
    [-618, 0.34, 0.80, 98, 128, -0.15, true],     // left of the text: a peak
    [-566, 0.80, 0.50, 80, 92, 0.45, true],       //   and a lower shoulder
    [626, 0.58, 0.86, 100, 128, 0.18, true],      // right of the photo: a peak
    [570, 0.10, 0.50, 105, 80, -0.25, true],      //   and a lower shoulder
    [-880, 0.02, 0.55, 150, 110, 0.35, false],    // further out, for wide windows
    [-1180, 0.62, 0.72, 190, 170, 0.40, false],
    [1190, 0.25, 0.70, 190, 170, -0.40, false]
  ];
  // Stacked (photo on top, text below), the text fills the width, so the hills are small and
  // stand where it leaves room. Each row: x as a fraction of the width, y as a fraction of the
  // text block's height measured from its top, amplitude, sx, sy in px, rotation.
  const HERO_HILLS_STACKED = [
    [0.90, 0.25, 0.50, 60, 55, 0.20],     // beside the name
    [0.80, 0.96, 0.52, 75, 60, -0.20],    // after the last button
    [-0.10, 0.60, 0.45, 80, 110, 0.15],   // off the left edge
    [0.12, -0.10, 0.40, 110, 60, -0.10]   // behind the foot of the photo
  ];

  // A fixed scatter of numbers between 0 and 1. The hills below the hero are generated, and
  // drawing their sizes and places from this keeps them where they were when the page is laid
  // out again.
  function scatter(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
    return s - Math.floor(s);
  }

  // Each hill wanders slowly about its place. The id fixes how, so that laying the page out
  // again does not make a hill jump to another point on its round.
  function addHill(id, x, y, amp, sx, sy, rot, kept) {
    if (kept) x = Math.max(-0.9 * sx, Math.min(x, W + 0.9 * sx));
    hills.push({
      ax: x, ay: y, amp: amp, sx: sx, sy: sy, rot: rot,
      seed: 6.283 * scatter(id + 0.5), drift: stacked ? 14 : 34, rate: 0.10 + 0.065 * scatter(id + 0.25)
    });
  }

  function layoutHills() {
    hills = [];
    // Where the content fills the window, a small peak stands in the room to the right of each
    // section heading.
    const headings = [];
    if (crowded) {
      document.querySelectorAll('h2').forEach(function (heading) {
        const box = heading.getBoundingClientRect();
        const y = box.top + window.scrollY + box.height / 2;
        if (!box.height || y < heroBottom) return;
        headings.push(y);
        addHill(20 + headings.length, column[1] - 0.14 * (column[1] - column[0]), y, 0.48, 62, 50, 0.10, false);
      });
    }

    if (stacked) {
      HERO_HILLS_STACKED.forEach(function (row, i) {
        addHill(10 + i, row[0] * W, textBox.y + row[1] * textBox.h, row[2], row[3], row[4], row[5], false);
      });
      // Below the hero, hills stand half off each edge in turn, all the way down and a little
      // past the end.
      for (let y = heroBottom + 230, k = 0; y < P + 120; y += 310, k++) {
        const right = k % 2 === 1;
        if (right && headings.some(function (h) { return Math.abs(h - y) < 150; })) continue;
        addHill(40 + k, right ? 1.08 * W : -0.08 * W, y + 60 * (scatter(k) - 0.5), 0.46, 85, 105, right ? 0.25 : -0.20, false);
      }
      return;
    }

    const centre = (column[0] + column[1]) / 2;
    HERO_HILLS.forEach(function (row, i) {
      addHill(i, centre + row[0], row[1] * heroBottom, row[2], row[3], row[4], row[5], row[6]);
    });
    // Below the hero a range of peaks runs down each margin, every other one with a shoulder,
    // and a second range of broader hills stands further out. Both carry on a little past the
    // end of the page, so that the terrain does not stop short of it.
    [-1, 1].forEach(function (side) {
      const base = side < 0 ? 1000 : 2000;
      for (let y = heroBottom + (side < 0 ? 200 : 130), k = 0; y < P + 200; y += 330, k++) {
        const r = function (n) { return scatter(base + k * 10 + n); };
        addHill(base + k * 10, centre + side * (600 + 70 * r(1)), y + 70 * (r(2) - 0.5),
          0.52 + 0.34 * r(3), 88 + 20 * r(4), 95 + 30 * r(5), 0.6 * (r(6) - 0.5), true);
        if (k % 2 === 0) {
          addHill(base + k * 10 + 5, centre + side * (555 + 50 * r(7)), y + 165, 0.44, 72, 78, side * 0.4, true);
        }
      }
      for (let y = heroBottom + (side < 0 ? 330 : 520), k = 0; y < P + 300; y += 480, k++) {
        const r = function (n) { return scatter(base + 500 + k * 10 + n); };
        addHill(base + 500 + k * 10, centre + side * (900 + 300 * r(1)), y + 100 * (r(2) - 0.5),
          0.55 + 0.17 * r(3), 150 + 40 * r(4), 140 + 40 * r(5), 0.8 * (r(6) - 0.5), false);
      }
    });
  }

  const pointer = { x: 0, y: 0, clientX: 0, clientY: 0, amp: 0, active: false, seen: false, movedAt: 0 };
  let pins = [];

  function setBump(i, x, y, amp, sx, sy, rot) {
    bumpA[i * 4] = x;
    bumpA[i * 4 + 1] = y;
    bumpA[i * 4 + 2] = amp;
    bumpB[i * 4] = 1 / sx;
    bumpB[i * 4 + 1] = 1 / sy;
    bumpB[i * 4 + 2] = Math.cos(rot);
    bumpB[i * 4 + 3] = Math.sin(rot);
  }

  function smoothstep(a, b, x) {
    const t = Math.max(0, Math.min((x - a) / (b - a), 1));
    return t * t * (3 - 2 * t);
  }

  // When first shown, the hills grow from a third of their height to all of it.
  function heightNow() {
    if (time < risingFrom) return 1;
    const t = Math.min((time - risingFrom) / RISE_TIME, 1);
    return 0.34 + 0.66 * (1 - Math.pow(1 - t, 3));
  }

  function updateSurface(dt, height) {
    grown = height;
    bandTop = Math.max(0, scroll - BAND);
    bandBottom = Math.min(P, scroll + VH + BAND);

    let n = 0;
    for (let i = 0; i < hills.length && n < MAX_TERRAIN; i++) {
      const h = hills[i];
      const x = h.ax + h.drift * Math.cos(time * h.rate + h.seed);
      const y = h.ay + h.drift * 0.7 * Math.sin(time * h.rate * 1.31 + h.seed * 1.7);
      // A hill far from the stretch of page in play costs something and shows nothing, so it is
      // left out. It is lowered gradually on the way there, so that nothing jumps when it goes;
      // by then it is too far off for the window to see the difference.
      const outside = Math.max(-x, x - W, bandTop - y, y - bandBottom, 0) / Math.max(h.sx, h.sy);
      const inPlay = 1 - smoothstep(1.9, 2.5, outside);
      if (inPlay <= 0) continue;
      const amp = h.amp * grown * inPlay * (1 + 0.10 * Math.sin(time * 0.21 + h.seed * 2.3));
      setBump(n++, x, y, amp, h.sx, h.sy, h.rot);
    }

    // The pointer's hill trails the pointer slightly and sinks once it has been still for a while.
    const target = pointer.active && time - pointer.movedAt < 7 ? 0.46 : 0;
    pointer.amp += (target - pointer.amp) * (1 - Math.exp(-dt / (target > pointer.amp ? 0.45 : 1.3)));
    const follow = 1 - Math.exp(-dt / 0.11);
    pointer.x += (pointer.clientX - pointer.x) * follow;
    pointer.y += (pointer.clientY + scroll - pointer.y) * follow;
    if (pointer.amp > 0.004) setBump(n++, pointer.x, pointer.y, pointer.amp, 120, 120, 0);

    // A pinned peak springs up a little past its full height, settles, and later sinks away.
    pins = pins.filter(function (pin) { return time < pin.sinkAt + 4; });
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i];
      if (pin.y < bandTop - 5 * PIN_RADIUS || pin.y > bandBottom + 5 * PIN_RADIUS) continue;
      const age = time - pin.born;
      const sprung = 1 - Math.exp(-5.5 * age) * Math.cos(9 * age);
      const amp = 0.5 * sprung * (1 - smoothstep(pin.sinkAt, pin.sinkAt + 4, time));
      setBump(n++, pin.x, pin.y, amp, PIN_RADIUS, PIN_RADIUS, 0);
    }
    bumpCount = n;

    for (let j = 0; j < 3; j++) {
      const w = WAVES[j];
      const k = 2 * Math.PI / (w.length * Math.max(0.7, Math.min(W / 1440, 1.3)));
      waves[j * 4] = Math.cos(w.angle) * k;
      waves[j * 4 + 1] = Math.sin(w.angle) * k;
      waves[j * 4 + 2] = time * w.speed + 2.1 * j;
      waves[j * 4 + 3] = w.amp;
    }
  }

  // Height and slope of the surface at one point. Mirrors surface() in the shaders.
  const sample = { h: 0, gx: 0, gy: 0 };
  function sampleSurface(x, y) {
    let h = 0, gx = 0, gy = 0;
    for (let i = 0; i < bumpCount; i++) {
      const dx = x - bumpA[i * 4], dy = y - bumpA[i * 4 + 1];
      const ix = bumpB[i * 4], iy = bumpB[i * 4 + 1], c = bumpB[i * 4 + 2], s = bumpB[i * 4 + 3];
      const qx = (dx * c + dy * s) * ix;
      const qy = (dy * c - dx * s) * iy;
      const r2 = qx * qx + qy * qy;
      if (r2 > REACH) continue;
      const e = bumpA[i * 4 + 2] * Math.exp(-0.5 * r2);
      h += e;
      gx -= e * (qx * c * ix - qy * s * iy);
      gy -= e * (qx * s * ix + qy * c * iy);
    }
    for (let j = 0; j < 3; j++) {
      const kx = waves[j * 4], ky = waves[j * 4 + 1], amp = waves[j * 4 + 3];
      const phase = kx * x + ky * y + waves[j * 4 + 2];
      h += amp * Math.sin(phase);
      const slope = amp * Math.cos(phase);
      gx += slope * kx;
      gy += slope * ky;
    }
    sample.h = h;
    sample.gx = gx;
    sample.gy = gy;
    return sample;
  }

  // ── Agents ─────────────────────────────────────────────────────────────────
  // Noisy gradient ascent with a capped step: each agent heads for higher ground, never
  // faster than its own top speed, with some random wander so no two routes match.
  // An episode ends on a summit or after its time runs out, and the agent starts again.
  //
  // Only the stretch of page on screen, and a band above and below it, is kept going. An agent
  // that scrolling leaves behind ends its episode there and starts its next one in the band.

  let agents = [];
  let wanted = 0;               // how many agents the band has room for
  let roomClock = 0;
  let trailClock = 0;
  let ripples = [];             // { x, y, level, born }
  let pings = [];               // the rings sent out by clicks: { x, y, born }

  function rand(a, b) { return a + Math.random() * (b - a); }

  function gauss() {
    return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
  }

  // Whether an agent may start at a point: the ground there has to rise enough to be worth
  // climbing (less, in proportion, while the hills are still growing). Spots behind the hero
  // text and behind the content column are ruled out, so the agents stay out of the way of
  // reading, unless the content fills the window. Then it covers nearly everything, and they
  // may start behind it, where they are drawn fainter. Leaves the surface at that point in
  // `sample`.
  function canStartAt(x, y) {
    if (!stacked && Math.hypot((x - quiet[0]) / quiet[2], (y - quiet[1]) / quiet[3]) < 1) return false;
    if (!crowded && y > heroBottom - 40 && x > column[0] - 30 && x < column[1] + 30) return false;
    const s = sampleSurface(x, y);
    return Math.hypot(s.gx, s.gy) >= SLOPE_WORTH_CLIMBING * grown;
  }

  // Starts an agent's next episode. Returns false if there is nowhere for it to start.
  function spawn(agent) {
    let startX = 0, startY = 0, found = false;
    if (agent.calledTo) {
      // Called over by a click: start on the ground around the foot of the new peak.
      const angle = rand(0, Math.PI * 2), distance = PIN_RADIUS * rand(2.2, 3.4);
      startX = agent.calledTo.x + Math.cos(angle) * distance;
      startY = agent.calledTo.y + Math.sin(angle) * distance;
      found = true;
      agent.calledTo = null;
    } else {
      // Start at the foot of a slope: of a dozen random spots in the band, take the lowest
      // one an agent may start at. Keep looking a while longer if none of the dozen will do.
      let lowest = Infinity;
      for (let k = 0; k < 12 || (!found && k < 40); k++) {
        const x = rand(0, W), y = rand(bandTop, bandBottom);
        if (canStartAt(x, y) && sample.h < lowest) { lowest = sample.h; startX = x; startY = y; found = true; }
      }
    }
    if (!found) return false;
    agent.x = startX;
    agent.y = startY;
    agent.vx = 0;
    agent.vy = 0;
    agent.age = 0;
    agent.life = rand(9, 17);
    agent.leaving = 0;
    agent.speed = rand(38, 78);
    agent.wander = rand(6, 16);
    agent.size = rand(0.85, 1.15);
    for (let j = 0; j < TRAIL; j++) {
      agent.trail[j * 2] = startX;
      agent.trail[j * 2 + 1] = startY;
    }
    return true;
  }

  // Adds an agent, if there is somewhere for it to start.
  function addAgent() {
    const agent = { trail: new Float32Array(TRAIL * 2), calledTo: null };
    if (!spawn(agent)) return null;
    agents.push(agent);
    return agent;
  }

  // How many agents the band has room for, going by how much of it they could start from.
  function countRoom() {
    let room = 0;
    for (let i = 0; i < 36; i++) {
      for (let j = 0; j < 20; j++) {
        if (canStartAt((i + 0.5) / 36 * W, bandTop + (j + 0.5) / 20 * (bandBottom - bandTop))) room++;
      }
    }
    const startable = room / 720 * W * (bandBottom - bandTop);   // px²
    return Math.min(Math.round(startable / (crowded ? 5000 : 3200)), MAX_AGENTS);
  }

  // True where the ground is lower on every side: a summit, rather than a saddle or a flat.
  function onSummit(x, y, height) {
    for (let k = 0; k < 6; k++) {
      const angle = k * Math.PI / 3;
      if (sampleSurface(x + 14 * Math.cos(angle), y + 14 * Math.sin(angle)).h > height) return false;
    }
    return true;
  }

  // Starts a ripple at the height the agent arrived at. A summit that is still rippling from
  // one arrival does not start another for the next.
  function sendRipple(x, y, height) {
    for (let i = 0; i < ripples.length; i++) {
      const r = ripples[i];
      if (time - r.born < RIPPLE_GAP && Math.hypot(r.x - x, r.y - y) < 80) return;
    }
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({ x: x, y: y, level: (height - DATUM) / INTERVAL, born: time });
  }

  // One step of an agent's climb.
  function climb(a, dt, rippling) {
    const s = sampleSurface(a.x, a.y);
    const height = s.h, slope = Math.hypot(s.gx, s.gy);
    const pace = slope > 1e-7 ? a.speed * Math.tanh(slope / SLOPE_FULL_SPEED) / slope : 0;
    const settle = 1 - Math.exp(-dt / 0.45);
    a.vx += (s.gx * pace - a.vx) * settle + gauss() * a.wander * Math.sqrt(dt);
    a.vy += (s.gy * pace - a.vy) * settle + gauss() * a.wander * Math.sqrt(dt);
    a.x += a.vx * dt;
    a.y += a.vy * dt;
    a.age += dt;

    if (slope < SLOPE_ARRIVED && a.age > 1 && onSummit(a.x, a.y, height)) {
      a.leaving = 0.0001;
      if (rippling && height > SUMMIT_HEIGHT) sendRipple(a.x, a.y, height);
    } else if (a.age > a.life || a.x < -30 || a.x > W + 30) {
      a.leaving = 0.0001;
    }
  }

  function remember(a) {
    a.trail.copyWithin(2, 0, (TRAIL - 1) * 2);
    a.trail[0] = a.x;
    a.trail[1] = a.y;
  }

  // Runs an agent that has just started ahead by up to a few seconds, so that ground which has
  // only now come into play is found with climbs under way, not all beginning at once.
  function headStart(a) {
    for (let k = Math.floor(rand(0, 120)); k > 0 && a.leaving === 0; k--) {
      climb(a, TRAIL_STEP, false);
      remember(a);
    }
  }

  function updateAgents(dt) {
    trailClock += dt;
    const record = trailClock >= TRAIL_STEP;
    if (record) trailClock = Math.min(trailClock - TRAIL_STEP, TRAIL_STEP);

    // The room is counted afresh every so often, since scrolling, the pointer and pinned
    // peaks all change how much ground there is to climb.
    roomClock += dt;
    if (roomClock > 1.5 && grown === 1) {
      roomClock = 0;
      wanted = countRoom();
    }

    for (let i = agents.length - 1; i >= 0; i--) {
      const a = agents[i];
      let gone = false;
      if (a.leaving > 0) {
        // Fading out at the end of an episode, still coasting to a stop. If there is no longer
        // room for it, or nowhere to start, it does not come back.
        a.leaving += dt / 0.35;
        if (a.leaving < 1) {
          a.x += a.vx * dt * (1 - a.leaving);
          a.y += a.vy * dt * (1 - a.leaving);
        } else {
          gone = (agents.length > wanted && !a.calledTo) || !spawn(a);
        }
      } else {
        climb(a, dt, true);
        // Scrolling can leave an agent outside the band, well out of sight. It starts again
        // inside the band at once.
        if (a.y < bandTop - 30 || a.y > bandBottom + 30) {
          gone = !spawn(a);
          if (!gone) headStart(a);
        }
      }
      if (gone) {
        agents[i] = agents[agents.length - 1];
        agents.pop();
      } else if (record) {
        remember(a);   // also while an agent fades out, so that its trail draws in behind it
      }
    }
    // Newcomers arrive a few at a time.
    for (let k = 0; k < 4 && agents.length < wanted; k++) addAgent();

    ripples = ripples.filter(function (r) { return time - r.born < RIPPLE_LIFE; });
    pings = pings.filter(function (p) { return time - p.born < PING_LIFE; });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  const TRAIL_POINTS = TRAIL + 1;   // the head, then the remembered points
  const trailData = new Float32Array(MAX_AGENTS * TRAIL_POINTS * 2 * 5);
  const dotData = new Float32Array(MAX_AGENTS * 4);
  const rippleData = new Float32Array(MAX_RIPPLES * 4);
  const pingData = new Float32Array(MAX_PINGS * 4);

  // Fills the vertex data for the agents on screen and returns how many there are.
  function fillAgents() {
    const lead = trailClock / TRAIL_STEP;   // how far the head has moved on from the newest remembered point
    let count = 0, o = 0;
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i];
      if (a.y < scroll - 130 || a.y > scroll + VH + 130) continue;   // off screen, trail and all
      const t = a.trail;
      const appear = Math.min(a.age / 0.5, 1);
      const strength = 0.55 * appear * (1 - a.leaving);
      let nx = 0, ny = 0;
      // Point 0 is the head; point j after it is remembered point j - 1, newest first.
      for (let j = 0; j < TRAIL_POINTS; j++) {
        const x = j === 0 ? a.x : t[j * 2 - 2];
        const y = j === 0 ? a.y : t[j * 2 - 1];
        // The ribbon's sideways direction here, from the points just ahead and just behind.
        const aheadX = j < 2 ? a.x : t[j * 2 - 4], aheadY = j < 2 ? a.y : t[j * 2 - 3];
        const behind = Math.min(j, TRAIL - 1);
        const dx = aheadX - t[behind * 2], dy = aheadY - t[behind * 2 + 1];
        const length = Math.hypot(dx, dy);
        if (length > 1e-3) { nx = -dy / length; ny = dx / length; }

        const u = j === 0 ? 0 : Math.min((j - 1 + lead) / (TRAIL - 1), 1);   // 0 at the head, 1 at the tail's end
        const half = 0.9 * a.size * (1 - 0.85 * u);
        const out = half + 1;   // a px of room for the edge to soften in
        const alpha = strength * Math.pow(1 - u, 1.4);
        trailData[o++] = x + nx * out; trailData[o++] = y + ny * out;
        trailData[o++] = out; trailData[o++] = half; trailData[o++] = alpha;
        trailData[o++] = x - nx * out; trailData[o++] = y - ny * out;
        trailData[o++] = -out; trailData[o++] = half; trailData[o++] = alpha;
      }
      dotData[count * 4] = a.x;
      dotData[count * 4 + 1] = a.y;
      dotData[count * 4 + 2] = 1.45 * a.size * (0.5 + 0.5 * appear) * (1 - a.leaving);
      dotData[count * 4 + 3] = 0.9 * appear * (1 - a.leaving);
      count++;
    }
    return count;
  }

  function fillRipples() {
    for (let i = 0; i < ripples.length; i++) {
      const r = ripples[i];
      const age = time - r.born, t = age / RIPPLE_LIFE;
      rippleData[i * 4] = r.x;
      rippleData[i * 4 + 1] = r.y;
      rippleData[i * 4 + 2] = r.level - RIPPLE_SPEED * age;
      rippleData[i * 4 + 3] = Math.min(age / 0.15, 1) * (1 - t) * (1 - t);
    }
    for (let i = 0; i < pings.length; i++) {
      const p = pings[i];
      const t = (time - p.born) / PING_LIFE;
      pingData[i * 4] = p.x;
      pingData[i * 4 + 1] = p.y;
      pingData[i * 4 + 2] = 10 + 250 * (1 - Math.pow(1 - t, 3));   // fast at first, then easing out
      pingData[i * 4 + 3] = (1 - t) * (1 - t);
    }
  }

  let shown = false;

  function setShared(uniforms) {
    gl.uniform2f(uniforms.uSize, W, VH);
    gl.uniform1f(uniforms.uDpr, dpr);
    gl.uniform1f(uniforms.uScroll, scroll);
    gl.uniform4fv(uniforms.uQuiet, quiet);
    gl.uniform3fv(uniforms.uColumn, column);
  }

  function setSurface(uniforms) {
    gl.uniform1i(uniforms.uCount, bumpCount);
    gl.uniform4fv(uniforms.uBumpA, bumpA);
    gl.uniform4fv(uniforms.uBumpB, bumpB);
    gl.uniform4fv(uniforms.uWave, waves);
  }

  function draw() {
    gl.disable(gl.BLEND);
    if (coarse) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, coarse.framebuffer);
      gl.viewport(0, 0, coarse.width, coarse.height);
      gl.useProgram(terrain.program);
      setShared(terrain.uniforms);
      setSurface(terrain.uniforms);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    fillRipples();
    gl.useProgram(relief.program);
    setShared(relief.uniforms);
    if (coarse) {
      gl.bindTexture(gl.TEXTURE_2D, coarse.texture);
      gl.uniform1i(relief.uniforms.uTerrain, 0);
    } else {
      setSurface(relief.uniforms);
    }
    gl.uniform1i(relief.uniforms.uRipples, ripples.length);
    gl.uniform4fv(relief.uniforms.uRipple, rippleData);
    gl.uniform1i(relief.uniforms.uPings, pings.length);
    gl.uniform4fv(relief.uniforms.uPing, pingData);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const count = fillAgents();
    gl.useProgram(trails.program);
    setShared(trails.uniforms);
    gl.bindVertexArray(trailVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, trailBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, trailData, 0, count * TRAIL_POINTS * 2 * 5);
    gl.drawElements(gl.TRIANGLES, count * TRAIL * 6, gl.UNSIGNED_INT, 0);

    gl.useProgram(dots.program);
    setShared(dots.uniforms);
    gl.bindVertexArray(dotVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, dotBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, dotData, 0, count * 4);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);

    if (!shown) {
      shown = true;
      document.documentElement.classList.add('has-reward-landscape');
    }
  }

  // ── Sizing ─────────────────────────────────────────────────────────────────

  let densityCap = 2;   // lowered if frames run long

  function resize() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const density = Math.min(window.devicePixelRatio || 1, densityCap);
    const pageHeight = Math.max(document.documentElement.scrollHeight, height);
    const scrolled = window.scrollY;   // boxes come measured from the window; the map is measured from the page
    const heroBox = hero.getBoundingClientRect();
    const text = (hero.querySelector('.hero-text') || hero).getBoundingClientRect();
    const unchanged = width === W && height === VH && density === dpr && pageHeight === P &&
      Math.abs(text.left - textBox.x) < 1 && Math.abs(text.top + scrolled - textBox.y) < 1 &&
      Math.abs(text.width - textBox.w) < 1 && Math.abs(text.height - textBox.h) < 1;
    if (!width || !height || unchanged) return;

    const first = W === 0;
    const widened = width !== W;
    const wasStacked = stacked;
    if (width !== W || height !== VH || density !== dpr) {
      W = width;
      VH = height;
      dpr = density;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(VH * dpr);
      sizeCoarse();
    }
    P = pageHeight;
    heroBottom = heroBox.bottom + scrolled;
    textBox.x = text.left;
    textBox.y = text.top + scrolled;
    textBox.w = text.width;
    textBox.h = text.height;
    stacked = text.width > 0.8 * heroBox.width;
    crowded = stacked || heroBox.left < 70;
    quiet[0] = textBox.x + textBox.w / 2;
    quiet[1] = textBox.y + textBox.h / 2;
    quiet[2] = textBox.w * 0.62;
    quiet[3] = textBox.h * 0.66;
    column[0] = heroBox.left;
    column[1] = heroBox.right;
    // The column counts as starting where the hero ends. With motion turned off the map does
    // not scroll, so the column's text passes over all of it and it counts from the very top.
    column[2] = reducedMotion ? -1e6 : heroBottom;

    layoutHills();
    if (!reducedMotion) scroll = scrolled;
    // The room for agents is counted on the hills at full height, even if they are still rising.
    updateSurface(0, 1);
    wanted = countRoom();
    // A change of layout moves every hill, so the agents start afresh on the new ground. With
    // motion turned off they cannot walk to where the hills now are, so any change of width
    // counts.
    if (first || stacked !== wasStacked || (reducedMotion && widened)) {
      agents = [];
      for (let i = 0; i < wanted; i++) {
        const agent = addAgent();
        if (agent) headStart(agent);
      }
    }
    if (reducedMotion) draw();   // the one still frame
  }

  function step(dt) {
    time += dt;
    updateSurface(dt, heightNow());
    updateAgents(dt);
  }

  // ── Loop ───────────────────────────────────────────────────────────────────

  let running = false, lost = false, frameId = 0, lastFrame = 0;
  let slowFrames = 0, sampledFrames = 0;

  function frame(now) {
    // The first timestamp after a start can predate start() itself, so never step backwards.
    const elapsed = Math.max(0, (now - lastFrame) / 1000);
    lastFrame = now;
    scroll = window.scrollY;
    step(Math.min(elapsed, 0.05));
    draw();

    // Halve the extra pixel density if most of a two-second stretch ran under ~45fps.
    sampledFrames++;
    if (elapsed > 0.022) slowFrames++;
    if (sampledFrames >= 120) {
      if (slowFrames > 80 && densityCap > 1) {
        densityCap = Math.max(1, densityCap - 0.5);
        resize();
      }
      sampledFrames = 0;
      slowFrames = 0;
    }
    if (running) frameId = requestAnimationFrame(frame);
  }

  function start() {
    if (running || reducedMotion || lost || document.hidden) return;
    running = true;
    if (risingFrom === Infinity) risingFrom = time;
    lastFrame = performance.now();
    sampledFrames = 0;
    slowFrames = 0;
    frameId = requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(frameId);
  }

  // ── Input ──────────────────────────────────────────────────────────────────
  // The canvas fills the window, so a pointer event's place in the window is its place on the
  // canvas, and adding the scroll gives its place on the page.

  function onPointerMove(event) {
    if (event.pointerType === 'touch') return;
    pointer.clientX = event.clientX;
    pointer.clientY = event.clientY;
    if (!pointer.seen) {
      pointer.seen = true;
      pointer.x = event.clientX;
      pointer.y = event.clientY + window.scrollY;
    }
    pointer.active = true;
    pointer.movedAt = time;
  }

  // A click on empty space pins a peak there, sends a ring out from it, and calls over the
  // agents that have been climbing longest, which start again around its foot. Clicks on text,
  // links, pictures, the publication tiles and the sheet they open are left alone.
  function onClick(event) {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('a, button, input, textarea, select, label, p, h1, h2, h3, img, dialog, .paper-tile, .site-footer')) return;
    const x = event.clientX, y = event.clientY + window.scrollY;
    const standing = pins.filter(function (pin) { return pin.sinkAt > time; });
    if (standing.length >= 4) standing[0].sinkAt = time;
    if (pins.length >= MAX_PINS) pins.shift();
    const pin = { x: x, y: y, born: time, sinkAt: time + 16 };
    pins.push(pin);
    if (pings.length >= MAX_PINGS) pings.shift();
    pings.push({ x: x, y: y, born: time });

    const climbing = agents.filter(function (a) { return a.leaving === 0; });
    climbing.sort(function (a, b) { return b.age - a.age; });
    for (let i = 0; i < Math.min(CALLED, climbing.length); i++) {
      climbing[i].calledTo = pin;
      climbing[i].leaving = 0.0001;
    }
  }

  // ── Start-up ───────────────────────────────────────────────────────────────

  try {
    setupGl();
  } catch (error) {
    console.warn('reward-landscape:', error);
    return;
  }

  resize();
  window.addEventListener('resize', resize);
  window.addEventListener('load', resize);
  if (window.ResizeObserver) new ResizeObserver(resize).observe(document.body);

  canvas.addEventListener('webglcontextlost', function (event) {
    event.preventDefault();
    lost = true;
    stop();
  });
  canvas.addEventListener('webglcontextrestored', function () {
    lost = false;
    try { setupGl(); } catch (error) { return; }
    if (reducedMotion) draw(); else start();
  });

  if (reducedMotion) return;

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', function () { pointer.active = false; });
  window.addEventListener('click', onClick);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop(); else start();
  });
  start();
})();
