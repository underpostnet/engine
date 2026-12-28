'use strict';

/**
 * @module test/cyberia/support/game-client
 * @description What a player sees and does in the game client. The client is one canvas: a player finds a control by
 * its colour and place, and so does this module. The places are those of the 1280x800 page of a journey.
 */

import { PNG } from 'pngjs';

/** What the client draws, by its colours: `UMAP_COLOR_ONLINE`, `MODAL_ACCEPT`, `C_BTN_ACTIVATE`, `MAP_MARKER_PLAYER`… */
const COLOURS = Object.freeze({
  connected: [60, 220, 80],
  mapName: [240, 215, 100],
  player: [255, 52, 64],
  exit: [60, 200, 255],
  worn: [96, 191, 245],
  activeTab: [65, 102, 162],
  online: [110, 255, 150],
  travel: [38, 138, 76],
  equip: [30, 120, 60],
});

const CENTRE = Object.freeze({ x: 640, y: 400 });
const MINIMAP_CENTRE = Object.freeze({ x: 1130, y: 216 });
const MINIMAP_BUTTON = Object.freeze({ x: 1216, y: 24 });
const MAP_READOUT = Object.freeze({ x: 110, y: 24 });
const UNIVERSE_TAB = Object.freeze({ x: 204, y: 72 });
/** From the status mark of a world card to its picture. */
const CARD_OFFSET = 50;

/** The parts of the screen. */
const AREAS = Object.freeze({
  connection: { left: 50, right: 64, top: 8, bottom: 24 },
  mapName: { left: 62, right: 230, top: 10, bottom: 26 },
  mapHeader: { top: 56, bottom: 90 },
  minimap: { left: 980, right: 1244, top: 84, bottom: 350 },
  bag: { top: 730 },
  body: { left: 560, right: 720, top: 320, bottom: 480 },
});

/** The side of one cell on the ground. */
const CELL = 45;
/** The ground a player can tap: the panels of the HUD cover the rest. */
const GROUND = Object.freeze({ x: 310, y: 250 });
/**
 * Ground pixels for one pixel of the minimap, where a map of 64 cells fits in 264. On a wider map a tap falls short, and
 * the next one corrects it.
 */
const MINIMAP_SCALE = CELL / (264 / 64);

const readScreen = async (page) => PNG.sync.read(await page.screenshot());

const isColour = (data, at, colour, tolerance) =>
  colour.every((value, channel) => Math.abs(data[at * 4 + channel] - value) <= tolerance);

/**
 * The patches of one colour on a screen, the largest first.
 * @param {{width: number, height: number, data: Buffer}} screen
 * @param {number[]} colour - Red, green and blue.
 * @param {{tolerance?: number, minimum?: number, left?: number, right?: number, top?: number, bottom?: number}} [options] -
 *   `minimum` is the smallest patch, in pixels; the sides limit the part of the screen.
 * @returns {Array<{x: number, y: number, left: number, right: number, top: number, bottom: number, width: number,
 *   height: number, area: number}>} `x` and `y` are the centre.
 */
const findPatches = (
  { width, height, data },
  colour,
  { tolerance = 8, minimum = 24, left = 0, right = width, top = 0, bottom = height } = {},
) => {
  const pending = new Uint8Array(width * height);
  for (let y = top; y < Math.min(height, bottom); y++)
    for (let x = left; x < Math.min(width, right); x++)
      if (isColour(data, y * width + x, colour, tolerance)) pending[y * width + x] = 1;
  const patches = [];
  for (let start = 0; start < pending.length; start++) {
    if (!pending[start]) continue;
    const box = { left: width, right: 0, top: height, bottom: 0, area: 0 };
    const stack = [start];
    pending[start] = 0;
    while (stack.length) {
      const at = stack.pop();
      const x = at % width;
      const y = (at - x) / width;
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x);
      box.top = Math.min(box.top, y);
      box.bottom = Math.max(box.bottom, y);
      box.area += 1;
      for (const next of [x > 0 && at - 1, x < width - 1 && at + 1, at - width, at + width])
        if (next !== false && pending[next]) {
          pending[next] = 0;
          stack.push(next);
        }
    }
    if (box.area >= minimum)
      patches.push({
        ...box,
        x: (box.left + box.right) / 2,
        y: (box.top + box.bottom) / 2,
        width: box.right - box.left + 1,
        height: box.bottom - box.top + 1,
      });
  }
  return patches.sort((a, b) => b.area - a.area);
};

/**
 * Looks at the screen until it shows something.
 * @param {string} what - What the player waits for, for the error.
 * @param {(screen: object) => any} look - Gives nothing while the screen does not show it.
 * @param {{page: object, person: object}} journey
 * @param {number} [seconds=30]
 */
const see = async (what, look, { page, person }, seconds = 30) => {
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await person.pause()) {
    const sight = look(await readScreen(page));
    if (sight) return sight;
  }
  throw new Error(`the game shows no ${what} after ${seconds} seconds`);
};

/** Taps a point and returns what `look` then finds. A game that does not react gets the tap again after 4 seconds. */
const tapFor = async (what, { x, y }, look, journey, tries = 5) => {
  await journey.person.clickAt(x, y);
  return see(what, look, journey, 4).catch((error) => {
    if (tries === 1) throw error;
    return tapFor(what, { x, y }, look, journey, tries - 1);
  });
};

/** The pixels of the map name in the toolbar, or null while the client has no connection or no map. */
const mapNameOf = (screen) => {
  if (!findPatches(screen, COLOURS.connected, { ...AREAS.connection, minimum: 12 }).length) return null;
  const { left, right, top, bottom } = AREAS.mapName;
  const ink = new Set();
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++)
      if (isColour(screen.data, y * screen.width + x, COLOURS.mapName, 40)) ink.add(y * screen.width + x);
  return ink.size > 60 ? ink : null;
};

/** Whether two readings show the same map name: the ground behind the toolbar changes some pixels. */
const isSameName = (a, b) => {
  const shared = [...a].filter((at) => b.has(at)).length;
  return shared / (a.size + b.size - shared) > 0.7;
};

/** Waits until two readings in a row show the player on one map, other than `previous` when it is set. */
const arrive = (journey, previous) => {
  let last = null;
  const look = (screen) => {
    const name = mapNameOf(screen);
    const settled = name && last && isSameName(name, last) && !(previous && isSameName(name, previous));
    last = name;
    return settled && name;
  };
  return see(previous ? 'other map' : 'map', look, journey, 60);
};

/** Taps the splash until the game starts: the client then removes its splash effects. */
const enterGame = async (journey) => {
  const { page, person } = journey;
  const splash = page.locator('#fx');
  await splash.waitFor({ state: 'attached', timeout: 60000 });
  for (const deadline = Date.now() + 120000; await splash.count();) {
    if (Date.now() > deadline) throw new Error('the game does not start');
    await person.clickAt(CENTRE.x, CENTRE.y);
  }
  await arrive(journey);
};

/** The player and the exits to other maps on the minimap, or null while the minimap is closed. */
const readMinimap = (screen) => {
  const [player] = findPatches(screen, COLOURS.player, { ...AREAS.minimap, minimum: 60 });
  const exits = findPatches(screen, COLOURS.exit, { ...AREAS.minimap, minimum: 40 }).filter(
    ({ width, height }) => width <= 18 && height <= 18,
  );
  return player ? { player, exits } : null;
};

/** A dead player wears nothing until its respawn: no cell of the bag has the edge of a worn item. */
const isAlive = (screen) => findPatches(screen, COLOURS.worn, { ...AREAS.bag, tolerance: 12, minimum: 100 }).length > 0;

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Walks `x` and `y` ground pixels, or as far as the ground shows; `stride` shortens the way. A tap names the cell of
 * the upper left corner of the player, one cell from the centre.
 */
const tapGround = ({ person }, { x, y }, stride = 1) => {
  const limit = Math.min(1, GROUND.x / Math.abs(x), GROUND.y / Math.abs(y)) * stride;
  return person.clickAt(CENTRE.x + x * limit - CELL, CENTRE.y + y * limit - CELL);
};

/**
 * Walks to the nearest exit of the map and stands on it until the player is on another map. The server finds the way
 * around obstacles. A player that dies on the way waits, and walks again from its respawn.
 */
const walkToAnotherMap = async (journey) => {
  const { page, person } = journey;
  let start = await arrive(journey);
  if (!readMinimap(await readScreen(page))) await tapFor('minimap', MINIMAP_BUTTON, readMinimap, journey);
  let closed = [];
  let goal = null;
  let last = null;
  let stride = 1;
  for (const deadline = Date.now() + 180000; Date.now() < deadline; await person.pause()) {
    const screen = await readScreen(page);
    const name = mapNameOf(screen);
    if (name && !isSameName(name, start)) {
      const arrived = await arrive(journey, start);
      if (goal && last && distance(goal, last) < 8) return;
      // A respawn on another map is no walk through a portal.
      [start, closed, goal, last] = [arrived, [], null, null];
      continue;
    }
    const view = readMinimap(screen);
    if (!view || !isAlive(screen)) continue;
    const { player, exits } = view;
    // An exit that opens no other map in its time is left for the next one.
    if (goal && Date.now() > goal.until) {
      closed.push(goal);
      goal = null;
    }
    const [nearest] = exits
      .filter((exit) => !closed.some((other) => distance(exit, other) < 4))
      .sort((a, b) => distance(a, player) - distance(b, player));
    // The gate marks the first cell of the portal: the centre of a player on it is half a cell further.
    if (!goal && nearest) goal = { x: nearest.x + 2, y: nearest.y + 2, until: Date.now() + 60000 };
    // The marker of the player covers a gate beside it: a few steps away, the minimap shows it again.
    if (!goal) {
      await tapGround(journey, { x: (player.x < MINIMAP_CENTRE.x ? 4 : -4) * CELL, y: 0 });
      await person.pause(1000);
      continue;
    }
    // A step that does not start is tried shorter.
    stride = last && distance(player, last) < 1 && stride > 0.25 ? stride / 2 : 1;
    last = player;
    // On the gate the player stands still: the portal takes a moment.
    if (distance(goal, player) < 3) continue;
    const step = { x: (goal.x - player.x) * MINIMAP_SCALE, y: (goal.y - player.y) * MINIMAP_SCALE };
    await tapGround(journey, step, stride);
    await person.pause(500);
  }
  throw new Error('the player finds no way to another map');
};

/** The world cards of the universe map: those in service, and the frame of the card of the player's world. */
const readUniverse = (screen) => {
  const [frame] = findPatches(screen, COLOURS.player, { top: AREAS.mapHeader.bottom, minimum: 400 });
  const online = findPatches(screen, COLOURS.online);
  const isHere = ({ x, y }) => frame.left <= x && x <= frame.right && frame.top <= y && y <= frame.bottom;
  return frame && online.length > 1
    ? { here: online.find(isHere), others: online.filter((card) => !isHere(card)) }
    : null;
};

/** The open tab of the map, or nothing while the map is closed. */
const activeTab = (screen) => findPatches(screen, COLOURS.activeTab, { ...AREAS.mapHeader, minimum: 800 })[0];

/** Opens the universe map. */
const openUniverse = async (journey) => {
  await tapFor('world map', MAP_READOUT, activeTab, journey);
  return tapFor('universe with a world to travel to', UNIVERSE_TAB, readUniverse, journey);
};

/** Travels to the other world of the universe map, and waits until the player is on one of its maps. */
const travelToOtherWorld = async (journey) => {
  const start = await arrive(journey);
  const {
    others: [card],
  } = await openUniverse(journey);
  const travelButton = (screen) => findPatches(screen, COLOURS.travel, { minimum: 2000 })[0];
  const world = { x: card.x + CARD_OFFSET, y: card.y + CARD_OFFSET };
  const button = await tapFor('travel button', world, travelButton, journey);
  // The map closes when the player leaves.
  await tapFor('departure', button, (screen) => !activeTab(screen), journey);
  await arrive(journey, start);
};

/** The equip button of the item card: 200 pixels wide, so no part of the world passes for it. */
const equipButton = (screen) =>
  findPatches(screen, COLOURS.equip, { tolerance: 14, minimum: 1500 }).find(
    ({ width, height }) => 180 <= width && width <= 204 && 28 <= height && height <= 44,
  );

/** Equips the item of this colour: a tap on its cell of the bag, then the button of its card. The player then wears it. */
const equipItem = async (journey, colour) => {
  // The bag draws an item that is not worn at half light.
  const shade = colour.map((value) => value / 2);
  const icon = (screen) => findPatches(screen, shade, { ...AREAS.bag, tolerance: 16, minimum: 200 })[0];
  const cell = await see('item in the bag', icon, journey, 60);
  const equip = await tapFor('equip button', cell, equipButton, journey);
  const worn = (screen) => findPatches(screen, colour, { ...AREAS.body, minimum: 1000 })[0];
  await tapFor('item on the player', equip, worn, journey);
};

export { enterGame, equipItem, travelToOtherWorld, walkToAnotherMap };
