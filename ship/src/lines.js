import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NearestFilter,
  RedFormat,
  RGBAFormat,
  UnsignedByteType,
  Vector2,
  Vector3,
} from 'three/webgpu';
import {
  abs,
  clamp,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  ivec2,
  max,
  mix,
  mod,
  mx_noise_float,
  oneMinus,
  smoothstep,
  step,
  texture,
  time,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';

/**
 * A text in the lines of the water's grid, in small type: the preface.
 *
 * The words are in the lines. In patches that come and go, a line of the grid
 * turns into a line of the text, word by word, and later the words turn back
 * into the line. Everywhere else, the grid is as it always was.
 *
 * The text runs along the lines that are nearest to the viewer's left to right,
 * and it goes on `row` letters later on the next line toward the viewer.
 */

// The words in a frame this many CSS pixels high or more. In a lower frame, as
// on a phone, they are larger, so that they can be read (see fit).
const FULL = 480;
const LETTERS = 12; // between two lines of the grid
const FEWEST = 5;
const TALL = 0.45; // the height of a capital letter, in units
const LONG = 13; // the size of a patch along the text, in units

const GAP = 3; // letters of plain line between two paragraphs
const FACE = '600 64px "Martian Mono", monospace';
const FACE_LIMIT = 8000; // milliseconds

// One letter in the texture, in pixels.
const TILE_X = 32;
const TILE_Y = 64;
const CAPITAL = 40; // the height of a capital letter
const BASE = 50; // the baseline, from the top
const MIDDLE = (BASE - CAPITAL / 2) / TILE_Y; // the middle of a capital, as a share
const ACROSS = 16; // letters in one row of the texture
const TAPE = 256; // letters of the text in one row of the tape

const LANTERN = 6; // units around the pointer where the words show
const TURN = 0.45; // seconds for the words to go when the lines change direction
const SPREAD = 38; // units per second, on a hover on the name
const FAR = 100; // units: past the last words
const TITLE_PACE = 26; // letters per second
const TITLE_STAY = 11; // seconds

// The picture of the letters. The shader is built with an empty one, so both
// must have the same filters.
function sheetOf(pixels, width, height) {
  const map = new DataTexture(pixels, width, height, RedFormat, UnsignedByteType);
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 8;
  map.needsUpdate = true;
  return map;
}

// The text, one letter in each pixel: which letter, a random number for its
// word, how far the middle of the word is (in half letters, from 128), and
// whether it is a word at all.
function tapeOf(bytes, height) {
  const map = new DataTexture(bytes, TAPE, height, RGBAFormat, UnsignedByteType);
  map.magFilter = NearestFilter;
  map.minFilter = NearestFilter;
  map.needsUpdate = true;
  return map;
}

// The face of the letters loads beside the ship, so the ship never waits for it.
// If it is not in after FACE_LIMIT, the words use the computer's own monospace.
function faceIn() {
  const sheet = document.getElementById('web-fonts');
  const styles = !sheet || sheet.dataset.done ? Promise.resolve() : new Promise((resolve) => {
    sheet.addEventListener('load', resolve);
    sheet.addEventListener('error', resolve);
  });
  const face = styles.then(() => document.fonts.load(FACE, 'ABC')).catch(() => {});
  return Promise.race([face, new Promise((resolve) => { setTimeout(resolve, FACE_LIMIT); })]);
}

export function createLines() {
  const sheet = texture(sheetOf(new Uint8Array(64), 8, 8));
  const tape = texture(tapeOf(new Uint8Array(TAPE * 4), 1));
  const rows = uniform(1); // rows of letters in the sheet
  const count = uniform(1); // letters in the text
  const row = uniform(44); // letters from one line to the next: where the title breaks
  const lastLine = uniform(14); // letters in the second line of the title
  const shift = uniform(0); // which letter is at the middle of the grid
  const first = uniform(new Vector2(0, 0)); // the place of the first letter, in letters and lines
  const typed = uniform(0); // letters of the title that came up
  const erased = uniform(0); // and that went again
  const shown = uniform(0); // 0 to 1
  const axis = uniform(new Vector2(1, 0)); // the grid axis nearest to the viewer's left to right
  const spread = uniform(0); // units around the ship where every word is up
  const lantern = uniform(new Vector3(0, 0, 0)); // the pointer's x and z on the water, and its light

  const tune = {
    perCell: uniform(LETTERS), // letters between two lines of the grid
    capital: uniform(TALL), // the height of a capital letter, in units
    long: uniform(LONG), // the size of a patch, along the text and across it
    deep: uniform(7),
    pace: uniform(0.045), // how fast the patches change
    edge: uniform(0.15), // more is fewer patches
    soft: uniform(0.1),
    scatter: uniform(0.16), // how much each word has its own moment
    thin: uniform(0.22), // from this much of a letter in a pixel, it is ink
    thick: uniform(0.62),
    trough: uniform(0.66), // the share of a letter that shows in a trough
    sit: uniform(0), // 0: the words are in the line. 1: they stand on it
  };

  let loaded = false;
  let lit = false;
  let since = null; // seconds since the title began

  // Turns the text to the lines nearest to the viewer's left to right.
  const face = (camera) => {
    const e = camera.matrixWorld.elements;
    if (Math.abs(e[0]) > Math.abs(e[2])) axis.value.set(Math.sign(e[0]), 0);
    else axis.value.set(0, Math.sign(e[2]));
  };

  return {
    tune,
    get loaded() { return loaded; },

    /**
     * Sets the size of the words for a frame `height` CSS pixels high. Returns
     * whether the frame is a small one.
     */
    fit(height) {
      const letters = Math.max(FEWEST, Math.min(LETTERS, Math.round((LETTERS * height) / FULL)));
      tune.perCell.value = letters;
      tune.capital.value = (TALL * LETTERS) / letters;
      tune.long.value = LONG * Math.sqrt(LETTERS / letters);
      return letters < LETTERS * 0.75;
    },

    /**
     * Brings up all the words, from the ship outward, as a hover on a name
     * lights its chunk. They stay as long as the hover does.
     */
    light(on) {
      lit = on;
    },

    /**
     * One pixel of the water: `ink` is how much of it is a letter, and `lines`
     * is how much of it is a line of the grid.
     *
     * - `place`: the pixel in plan, with the drift.
     * - `local`: the same without the drift.
     * - `grid`: the lines at that pixel, across x and across z.
     * - `reach`: 1 near the viewer, 0 where the letters are too small.
     * - `ringAt`: the light of the rings from a click, at a place in the world.
     * - `height`: the wave there, from about -1 to 1.
     */
    paint({ place, local, cell, grid, reach, ringAt, height }) {
      const down = vec2(axis.y.negate(), axis.x); // to the next line of text
      const wide = float(cell).div(tune.perCell);
      const tall = tune.capital.mul(TILE_Y / CAPITAL);

      const u = dot(place, axis).div(wide);
      const v = dot(place, down).div(cell);
      const line = floor(v.add(0.5));
      const lift = tune.sit.mul(tune.capital.mul(0.5).add(0.12));
      const off = v.sub(line).mul(cell); // units from the line
      const col = floor(u);
      const s = fract(u);

      // The letter here. The first half of a space belongs to the word before
      // it, and the second half to the word after it.
      const read = (n) => tape.load(ivec2(mod(n, TAPE), floor(n.div(TAPE))));
      const n = mod(line.mul(row).add(col).add(shift), count);
      const glyph = floor(read(n).r.mul(255).add(0.5));
      const late = step(glyph, float(0.5)).mul(step(float(0.5), s));
      const word = read(mod(n.add(late), count));
      const middle = col.add(late).add(0.5).add(floor(word.b.mul(255).add(0.5)).sub(128).mul(0.5));

      // How far this word is up. All its letters use its middle, so it comes
      // and goes as one.
      const at = axis.mul(middle.mul(wide)).add(down.mul(line.mul(cell)));
      const world = at.sub(place.sub(local));
      const weather = mx_noise_float(vec3(middle.mul(wide).div(tune.long), line.mul(cell).div(tune.deep), time.mul(tune.pace)));
      const patch = smoothstep(tune.edge, tune.edge.add(tune.soft), weather.add(word.g.sub(0.5).mul(tune.scatter)));
      const lamp = oneMinus(smoothstep(float(LANTERN * 0.4), float(LANTERN), world.sub(lantern.xy).length())).mul(lantern.z);
      const from = vec2(middle, line).sub(first);
      const order = from.y.mul(row).add(from.x);
      const title = step(float(0), from.x)
        .mul(step(from.x, mix(row, lastLine, step(float(0.5), from.y))))
        .mul(step(float(-0.5), from.y))
        .mul(step(from.y, float(1.5)))
        .mul(smoothstep(order, order.add(9), typed))
        .mul(oneMinus(smoothstep(order, order.add(9), erased)));
      const all = oneMinus(smoothstep(spread.sub(9), spread, world.length().add(word.g.mul(5))));
      const up = max(max(max(max(patch, lamp), title), ringAt(world)), all)
        .mul(step(float(0.5), word.a))
        .mul(shown)
        .mul(reach);

      // The picture of the letter.
      const t = off.add(lift).div(tall).add(MIDDLE);
      const inside = step(float(0), t).mul(step(t, float(1)));
      const size = vec2(ACROSS, rows);
      const spot = vec2(mod(glyph, ACROSS), floor(glyph.div(ACROSS))).add(vec2(s, clamp(t, 0, 1))).div(size);
      // The level of detail comes from the plan, which has no jumps between two letters.
      const flat = vec2(dot(local, axis).div(wide), dot(local, down).div(tall)).div(size);
      const letter = smoothstep(tune.thin, tune.thick, sheet.sample(spot).grad(dFdx(flat), dFdy(flat)).r);

      // The line goes where its words are, and the lines across it stop there.
      const along = abs(axis.x);
      const own = mix(grid.x, grid.y, along);
      const cross = mix(grid.y, grid.x, along);
      const band = oneMinus(smoothstep(tune.capital.mul(0.5).add(0.06), tune.capital.mul(0.5).add(0.2), abs(off.add(lift))));
      // In a trough the letters are rougher than on a crest.
      const swell = mix(tune.trough, float(1), smoothstep(float(-0.7), float(0.7), height));
      return {
        ink: letter.mul(inside).mul(up).mul(swell),
        lines: max(own.mul(oneMinus(up.mul(oneMinus(tune.sit)))), cross.mul(oneMinus(up.mul(band)))),
      };
    },

    /** Puts a text in the lines. `blocks` is its title, the name, and its paragraphs. */
    async set(blocks) {
      const face = faceIn();
      const glyphs = new Map([[' ', 0]]);
      const letters = [];
      for (const block of blocks) {
        const text = block.replace(/[\u00ad\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
        if (!text) continue;
        for (const word of text.split(' ')) {
          const own = Math.floor(Math.random() * 256);
          const signs = [...word];
          signs.concat(' ').forEach((sign, i) => {
            if (!glyphs.has(sign)) glyphs.set(sign, glyphs.size);
            const half = signs.length - 2 * i - 1;
            letters.push(glyphs.get(sign), own, Math.max(0, Math.min(255, half + 128)), 255);
          });
        }
        for (let i = 0; i < GAP; i++) letters.push(0, 0, 128, 0);
      }
      if (!letters.length) return;
      await face;

      const high = Math.ceil(glyphs.size / ACROSS);
      const canvas = document.createElement('canvas');
      canvas.width = ACROSS * TILE_X;
      canvas.height = high * TILE_Y;
      const pen = canvas.getContext('2d', { willReadFrequently: true });
      pen.font = FACE;
      pen.fontStretch = 'condensed';
      pen.textAlign = 'center';
      pen.textBaseline = 'alphabetic';
      pen.fillStyle = '#fff';
      const model = pen.measureText('H');
      for (const [sign, n] of glyphs) {
        const x = (n % ACROSS) * TILE_X;
        const y = Math.floor(n / ACROSS) * TILE_Y;
        pen.save();
        // No letter goes into another's tile, as the dots of an Ö would.
        pen.beginPath();
        pen.rect(x, y, TILE_X, TILE_Y);
        pen.clip();
        pen.translate(x + TILE_X / 2, y + BASE);
        pen.scale(TILE_X / model.width, CAPITAL / model.actualBoundingBoxAscent);
        pen.fillText(sign, 0, 0);
        pen.restore();
      }
      const picture = pen.getImageData(0, 0, canvas.width, canvas.height).data;
      const pixels = new Uint8Array(canvas.width * canvas.height);
      for (let i = 0; i < pixels.length; i++) pixels[i] = picture[i * 4 + 3] > 120 ? 255 : 0;

      const lines = Math.ceil(letters.length / 4 / TAPE);
      const bytes = new Uint8Array(TAPE * lines * 4);
      bytes.set(letters);
      sheet.value = sheetOf(pixels, canvas.width, canvas.height);
      tape.value = tapeOf(bytes, lines);
      rows.value = high;
      count.value = letters.length / 4;
      loaded = true;
    },

    /**
     * Starts with the title: its first letter goes to the line nearest to this
     * place in plan, and the rest follows word by word.
     *
     * "Less situationships, more shipsituations" is one line of 40 letters, and
     * the name, 44 letters from its start, comes on the next line. Where there is
     * no room for that, with `narrow`, the title is two lines of 21 and 19 letters.
     */
    begin(x, z, cell, camera, narrow) {
      row.value = narrow ? 21 : 44;
      lastLine.value = narrow ? 19 : 14;
      if (shown.value === 0) face(camera);
      const { x: ax, y: az } = axis.value;
      const line = Math.round((z * ax - x * az) / cell);
      const col = Math.round(((x * ax + z * az) * tune.perCell.value) / cell);
      shift.value = -(line * row.value + col);
      first.value.set(col, line);
      since = 0;
    },

    /**
     * Call it on each frame. `show` is false where the text must not be, and
     * `pointer` is the pointer's place on the water, or null.
     */
    update(delta, camera, show, pointer) {
      const e = camera.matrixWorld.elements;
      const length = Math.hypot(e[0], e[2]) || 1;

      // The text goes to the other lines well after the diagonal, so that it
      // does not flip back and forth there. It changes while the words are gone.
      const turns = (axis.value.x * e[0] + axis.value.y * e[2]) / length < 0.62;
      const goal = loaded && show && !turns ? 1 : 0;
      const pace = delta / TURN;
      shown.value = goal > shown.value ? Math.min(goal, shown.value + pace) : Math.max(goal, shown.value - pace);
      if (turns && shown.value === 0) face(camera);

      if (since !== null) since += delta;
      typed.value = since === null ? 0 : since * TITLE_PACE;
      erased.value = since === null ? 0 : Math.max(0, since - TITLE_STAY) * TITLE_PACE;

      spread.value = lit ? Math.min(spread.value + delta * SPREAD, FAR) : Math.max(0, spread.value - delta * SPREAD * 1.6);
      if (pointer) lantern.value.set(pointer.x, pointer.z, lantern.value.z);
      const light = pointer ? 1 : 0;
      lantern.value.z += (light - lantern.value.z) * (1 - Math.exp(-delta * (pointer ? 5 : 1.5)));
    },
  };
}
