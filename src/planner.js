const sources = require('./sources');
const remoteMining = require('./remoteMining');
const minCut = require('./minCut');
const defense = require('./defense');
const boost = require('./boost');
const upgraders = require('./roles/upgrader');
const { PLAN_COSTS } = require('./move');
const { attempt } = require('./errors');

// Le plan est recalculé tous les INTERVAL ticks : les chantiers manquants sont recréés.
const INTERVAL = 100;
const MAX_RADIUS = 8;
// Types placés par le plan de base, dans l'ordre d'attribution des cases à RCL égal.
const PLANNED = [STRUCTURE_STORAGE, STRUCTURE_TOWER, STRUCTURE_EXTENSION];
// Structures des RCL 7 et 8, réservées près du stockage (planLate) dans cet ordre.
const LATE = [STRUCTURE_SPAWN, STRUCTURE_FACTORY, STRUCTURE_POWER_SPAWN, STRUCTURE_NUKER, STRUCTURE_OBSERVER];
// Types ajoutés au plan après coup (planLinks, planExtras, planLate), posés selon le RCL comme les autres.
const EXTRA = [STRUCTURE_LINK, STRUCTURE_TERMINAL, STRUCTURE_EXTRACTOR, STRUCTURE_LAB, ...LATE];
// Bloc de labs 4 × 4 (décalages depuis son coin) : les 2 labs d'entrée au centre sont à portée 2 de tous les autres
// (runReaction). La diagonale reste libre pour le passage ; les 8 labs de sortie la touchent tous, coins opposés vides.
const LAB_INPUTS = [[1, 2], [2, 1]];
const LAB_OUTPUTS = [[0, 1], [0, 2], [1, 0], [1, 3], [2, 0], [2, 3], [3, 1], [3, 2]];
const LAB_PATH = [[0, 0], [1, 1], [2, 2], [3, 3]];
// Structures vitales couvertes d'un rempart une fois la coupe de murs posée.
const CORE = [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];
// Chantiers laissés libres sur le compte (MAX_CONSTRUCTION_SITES) pour le spawn d'expansion.
const SITE_MARGIN = 20;
// RCL à partir duquel les routes sont posées sans condition ; avant, seulement une fois la salle équipée.
const ROAD_MIN_RCL = 3;
// RCL à partir duquel les conteneurs sont posés.
const CONTAINER_MIN_RCL = 2;
// Marge gardée autour de la base par la coupe : un RANGED_ATTACK resté dehors n'atteint aucune structure.
const CUT_MARGIN = 3;
// Structures du plan à au moins EDGE cases du bord : la coupe ne se pose pas à portée 1 d'une sortie (x = 2 au plus
// près), une structure en x = 2 tombait dans la coupe avec un rempart à entretenir dessus.
// ponytail: borne fixe sur les 4 côtés, perd un anneau de cases le long des bords fermés par le terrain.
const EDGE = 3;
// Coût d'une barrière de la coupe : (dégâts max des 2 premières tours / leurs dégâts sur la case) ^ CUT_TOWER_EXPONENT,
// de 1 au pied des tours à 4^3 = 64 au-delà de TOWER_FALLOFF_RANGE. Un goulot de 2 cases au bord de la salle coûte
// plus qu'une ligne de 8 cases sous le feu des tours : la coupe se resserre autour de la base.
// ponytail: exposant réglé à la main sur E25S3 (2 garde le goulot du bord) ; à revoir si une salle fait une coupe trop longue.
const CUT_TOWER_EXPONENT = 3;

// Chantier non entamé depuis ce nombre de ticks retiré (inaccessible, salle perdue, plan obsolète) :
// il libère une place sur MAX_CONSTRUCTION_SITES. Rien n'est perdu ; le planner le repose s'il est toujours voulu.
// ponytail: un chantier inaccessible mais encore voulu est reposé aussitôt, et ses builders restent ; à traiter si ça arrive.
const SITE_TTL = 5000;

// Chantiers de route actifs au plus par salle distante : le remoteBuilder les finit avant que d'autres soient posés.
const MAX_REMOTE_SITES = 5;

// Chantiers actifs au plus par salle, hors murs et remparts (1 point chacun, finis en un tick) :
// les builders finissent chaque structure au plus vite au lieu de se disperser.
const MAX_ACTIVE_SITES = 3;

// Chantiers que le planner peut encore poser sur ce passage : sur le compte, et dans la salle en cours.
let budget = 0;
let slots = 0;
// Vrai si un chantier voulu a été refusé faute de place dans la salle en cours.
let blocked = false;
// RCL de chaque salle lors de sa dernière planification, gardé jusqu'au reset du global.
const plannedLevel = {};
// Salles dont un chantier attend une place : replanifiées dès qu'un chantier se termine.
const waiting = {};

function isBarrier(type) {
  return type === STRUCTURE_WALL || type === STRUCTURE_RAMPART;
}

// Ordre de construction (plus petit d'abord), partagé par le planner et les builders.
// Les premières extensions passent avant la tour : la capacité finance des corps complets.
function priority(room, type) {
  const capacity = room.energyCapacityAvailable;
  if (type === STRUCTURE_SPAWN) return 0;
  if (type === STRUCTURE_EXTENSION && capacity < 650) return 1;
  if (type === STRUCTURE_TOWER) return 2;
  if (type === STRUCTURE_EXTENSION && capacity < 800) return 3;
  if (type === STRUCTURE_STORAGE || type === STRUCTURE_LINK) return 4;
  if (type === STRUCTURE_EXTENSION) return 5;
  if (type === STRUCTURE_CONTAINER) return 6;
  if (type === STRUCTURE_ROAD) return 7;
  return isBarrier(type) ? 9 : 8;
}

// Chantiers actifs de la salle (hors murs et remparts).
function activeSites(room) {
  return room.find(FIND_MY_CONSTRUCTION_SITES, { filter: (s) => !isBarrier(s.structureType) }).length;
}

// Pose un chantier dans la limite du budget du compte et des places de la salle (le type est le dernier argument).
function place(room, ...args) {
  const barrier = isBarrier(args[args.length - 1]);
  if (budget <= 0) return ERR_FULL;
  if (!barrier && slots <= 0) {
    blocked = true;
    return ERR_FULL;
  }
  const result = room.createConstructionSite(...args);
  if (result === OK) {
    budget--;
    if (!barrier) slots--;
  }
  return result;
}

// Coûts pour tracer les routes : réutilise routes, chantiers de route et routes gardées (même sans route
// construite), contourne les autres structures et les cases du plan de base (même pas encore construites).
// Les cases à coût non nul sont interdites au plan (planCells) : une extension sur une route gardée la ferait
// recalculer et déplacerait son bout (dépôt du contrôleur).
function costMatrix(room) {
  const costs = new PathFinder.CostMatrix();
  for (const id in room.memory.routes) {
    for (const k of room.memory.routes[id]) costs.set(Math.floor(k / 50), k % 50, PLAN_COSTS.road);
  }
  for (const id in room.memory.remoteRoads) {
    for (const k of room.memory.remoteRoads[id].path[room.name] || []) costs.set(Math.floor(k / 50), k % 50, PLAN_COSTS.road);
  }
  for (const type of [...PLANNED, ...EXTRA]) {
    for (const k of (room.memory.plan && room.memory.plan[type]) || []) costs.set(Math.floor(k / 50), k % 50, 255);
  }
  const objects = [...room.find(FIND_STRUCTURES), ...room.find(FIND_MY_CONSTRUCTION_SITES)];
  for (const o of objects) {
    if (o.structureType === STRUCTURE_ROAD) {
      costs.set(o.pos.x, o.pos.y, PLAN_COSTS.road);
    } else if (o.structureType !== STRUCTURE_CONTAINER && o.structureType !== STRUCTURE_RAMPART) {
      costs.set(o.pos.x, o.pos.y, 255);
    }
  }
  return costs;
}

// Distance (en cases, diagonales comprises) entre deux cases codées x * 50 + y.
function range(a, b) {
  return Math.max(Math.abs(Math.floor(a / 50) - Math.floor(b / 50)), Math.abs(a % 50 - b % 50));
}

// Cases (x * 50 + y) à exactement `r` cases de k.
function around(k, r) {
  const cells = [];
  for (let dx = -r; dx <= r; dx++) {
    for (let dy = -r; dy <= r; dy++) {
      // Hors de la salle : écarté, k + dx * 50 + dy retomberait sur la colonne voisine.
      const x = Math.floor(k / 50) + dx;
      const y = k % 50 + dy;
      if (Math.max(Math.abs(dx), Math.abs(dy)) === r && x >= 0 && x < 50 && y >= 0 && y < 50) cells.push(x * 50 + y);
    }
  }
  return cells;
}

// Hub du contrôleur : case du conteneur provisoire (dépôt des upgraders aux RCL 1 à 3, tas au sol avant le RCL 2)
// et case voisine du stockage (RCL 4), toutes deux à portée 2 du contrôleur : les upgraders postés autour
// restent à portée d'amélioration (3) et puisent directement dans le stockage une fois construit.
// Le conteneur reste le dépôt pendant la construction du stockage, puis il est détruit (sa case devient un poste).
// Choix : le plus de postes d'upgraders (cases praticables voisines à portée 3), puis le plus près du spawn.
// Conteneur de contrôleur déjà construit : sa case est reprise. Stockage déjà construit ailleurs : pas de case
// de stockage, le conteneur reste le dépôt. Renvoie { container, storage } (storage absent), ou null.
// Portée 2 plutôt que la portée 4 de harabibot : sans chaîne d'upgraders, elle ne laisserait que 3 postes.
function planHub(room, spawn, costs) {
  const ctrl = room.controller.pos;
  const terrain = room.getTerrain();
  const open = (x, y) => x >= 1 && x <= 48 && y >= 1 && y <= 48
    && terrain.get(x, y) !== TERRAIN_MASK_WALL && costs.get(x, y) !== 255;
  const ring = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) === 2 && open(ctrl.x + dx, ctrl.y + dy)) ring.push((ctrl.x + dx) * 50 + ctrl.y + dy);
    }
  }
  // Postes d'upgraders autour de la case k, hors la case `except` (le stockage, qui bloque le passage).
  const posts = (k, except) => {
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const x = Math.floor(k / 50) + dx;
        const y = k % 50 + dy;
        if ((dx || dy) && x * 50 + y !== except && open(x, y) && ctrl.getRangeTo(x, y) <= 3) n++;
      }
    }
    return n;
  };
  const existing = ctrl.findInRange(FIND_STRUCTURES, 2, { filter: (s) => s.structureType === STRUCTURE_CONTAINER })[0];
  let hub = null;
  let best = -Infinity;
  for (const container of existing ? [existing.pos.x * 50 + existing.pos.y] : ring) {
    const pairs = room.storage ? [] : ring.filter((s) => range(s, container) === 1);
    if (!pairs.length) pairs.push(undefined);
    for (const storage of pairs) {
      const score = (posts(container, storage) + (storage === undefined ? 0 : posts(storage))) * 100
        - spawn.pos.getRangeTo(Math.floor(container / 50), container % 50);
      if (score > best) {
        best = score;
        hub = storage === undefined ? { container } : { container, storage };
      }
    }
  }
  return hub;
}

// Cases libres (x * 50 + y) en damier autour du spawn, de la plus proche à la plus lointaine : les cases libres
// en diagonale laissent passer les créeps. Ni mur naturel, ni case à coût non nul (structure, route gardée),
// ni case à portée 2 d'une source ou du contrôleur, ni case voisine du hub (postes des upgraders).
function planCells(room, spawn, costs, hub) {
  const terrain = room.getTerrain();
  const avoid = [...sources.list(room), room.controller];
  const hubCells = hub ? [hub.container, hub.storage].filter((k) => k !== undefined) : [];
  const cells = [];
  for (let r = 2; r <= MAX_RADIUS; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || (dx + dy) % 2) continue;
        const x = spawn.pos.x + dx;
        const y = spawn.pos.y + dy;
        if (x < EDGE || x > 49 - EDGE || y < EDGE || y > 49 - EDGE || terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (costs.get(x, y) !== 0) continue;
        if (avoid.some((o) => o.pos.getRangeTo(x, y) <= 2)) continue;
        if (hubCells.some((k) => range(k, x * 50 + y) <= 1)) continue;
        cells.push(x * 50 + y);
      }
    }
  }
  return cells;
}

// Premier RCL qui autorise n + 1 structures de ce type.
function rclFor(type, n) {
  for (let rcl = 1; rcl <= 8; rcl++) if (CONTROLLER_STRUCTURES[type][rcl] > n) return rcl;
  return Infinity;
}

// Plan de base : hub du contrôleur (planHub) et, pour chaque type de PLANNED, cases (x * 50 + y) de toutes
// ses structures jusqu'au RCL 8, calculés une fois et gardés dans room.memory.plan. Les positions ne dérivent plus
// au gré des constructions. Le stockage va sur la case du hub ; les structures et chantiers déjà présents font
// partie du plan d'emblée ; le reste prend les cases de planCells, les plus proches du spawn allant aux structures
// des plus bas RCL (à RCL égal, dans l'ordre de PLANNED), sauf les extensions d'avant le RCL 4 qui prennent
// d'abord les cases touchant un chemin de source.
// La n-ième case d'un type est posée dès que le RCL autorise n + 1 structures de ce type (rclFor).
// ponytail: jamais recalculé (spawn détruit, damier trop petit pour tout placer) ; delete room.memory.plan pour le refaire.
function basePlan(room, spawn, costs) {
  if (room.memory.plan) return room.memory.plan;
  const hub = planHub(room, spawn, costs);
  const plan = { hub };
  const wanted = [];
  for (const type of PLANNED) {
    const isType = { filter: (s) => s.structureType === type };
    plan[type] = [...room.find(FIND_MY_STRUCTURES, isType), ...room.find(FIND_MY_CONSTRUCTION_SITES, isType)]
      .map((s) => s.pos.x * 50 + s.pos.y);
    if (type === STRUCTURE_STORAGE && !plan[type].length && hub && hub.storage !== undefined) {
      plan[type].push(hub.storage);
      costs.set(Math.floor(hub.storage / 50), hub.storage % 50, 255);
    }
    for (let n = plan[type].length; n < CONTROLLER_STRUCTURES[type][8]; n++) wanted.push({ type, rcl: rclFor(type, n) });
  }
  // Tri stable : à RCL égal, l'ordre de PLANNED est conservé.
  wanted.sort((a, b) => a.rcl - b.rcl);
  // Chemins des sources tracés avant le damier (gardés pour planRoute, leurs cases interdites au plan) :
  // les extensions d'avant le RCL 4 prennent d'abord les cases qui touchent un chemin de source,
  // que les haulers remplissent en passant.
  const touching = new Set();
  for (const source of sources.list(room)) {
    for (const pos of routePath(room, spawn, source, 1, costs) || []) {
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) touching.add((pos.x + dx) * 50 + pos.y + dy);
    }
  }
  const cells = planCells(room, spawn, costs, hub);
  for (const w of wanted) {
    if (!cells.length) break;
    const i = w.type === STRUCTURE_EXTENSION && w.rcl < 4 ? Math.max(0, cells.findIndex((k) => touching.has(k))) : 0;
    const [k] = cells.splice(i, 1);
    plan[w.type].push(k);
    costs.set(Math.floor(k / 50), k % 50, 255);
  }
  room.memory.plan = plan;
  return plan;
}

// Coins du spawn (diagonales) : extensions, pour fermer le damier autour de lui ; ses côtés restent des routes
// de sortie. Ajoutés une fois au plan (plan.corners), juste après les extensions déjà permises par le RCL,
// à la place des dernières prévues (les plus lointaines). Routes et chantiers qui y passaient sont retirés :
// les chemins gardés deviennent bloqués et sont recalculés par les côtés.
function planCorners(room, spawn, plan, costs) {
  if (plan.corners) return;
  plan.corners = true;
  const terrain = room.getTerrain();
  const used = new Set();
  for (const type of [...PLANNED, ...EXTRA]) for (const k of plan[type] || []) used.add(k);
  const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]]
    .map(([dx, dy]) => new RoomPosition(spawn.pos.x + dx, spawn.pos.y + dy, room.name))
    .filter((pos) => terrain.get(pos.x, pos.y) !== TERRAIN_MASK_WALL && !used.has(pos.x * 50 + pos.y)
      && pos.lookFor(LOOK_STRUCTURES).every((s) => s.structureType === STRUCTURE_ROAD));
  const ext = plan[STRUCTURE_EXTENSION];
  const allowed = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level];
  ext.splice(Math.min(ext.length, allowed), 0, ...corners.map((pos) => pos.x * 50 + pos.y));
  ext.length = Math.min(ext.length, CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][8]);
  for (const pos of corners) {
    costs.set(pos.x, pos.y, 255);
    for (const s of pos.lookFor(LOOK_STRUCTURES)) s.destroy();
    for (const s of pos.lookFor(LOOK_CONSTRUCTION_SITES)) if (s.my) s.remove();
  }
}

// Case du lien du hub : case libre à portée 2 du stockage qui touche le plus de postes d'upgraders, ou undefined.
function hubLinkCell(storage, posts, free) {
  let hub;
  let best = 0;
  for (const k of around(storage, 2).filter(free)) {
    const n = posts.filter((p) => range(p, k) === 1).length;
    if (n > best) {
      best = n;
      hub = k;
    }
  }
  return hub;
}

// Lien du hub que plus aucun poste ne touche (route construite depuis sur ces postes) : personne ne le vide, la source
// liée n'envoie plus rien. Sa case change au plan, l'ancien lien est détruit et buildPlan pose le nouveau.
// Seulement avec de quoi le reconstruire au stockage ; destroy() refuse (ERR_BUSY) avec un créep hostile dans la salle.
function moveHubLink(room, plan, posts, free, costs) {
  const old = plan.link[0];
  if (posts.some((p) => range(p, old) === 1)) return;
  const hub = hubLinkCell(plan.hub.storage, posts, free);
  if (hub === undefined || !room.storage || room.storage.store[RESOURCE_ENERGY] < CONSTRUCTION_COST[STRUCTURE_LINK]) return;
  const pos = new RoomPosition(Math.floor(old / 50), old % 50, room.name);
  const link = pos.lookFor(LOOK_STRUCTURES).find((s) => s.structureType === STRUCTURE_LINK);
  if (link && link.destroy() !== OK) return;
  removeSites([pos], STRUCTURE_LINK);
  plan.link[0] = hub;
  costs.set(Math.floor(hub / 50), hub % 50, 255);
}

// Cases des liens, ajoutées une fois au plan (room.memory.plan.link) quand le stockage du hub et les routes
// des sources sont connus. D'abord le lien du hub : case libre à portée 2 du stockage qui touche le plus de postes
// d'upgraders (upgrader.posts), déplacée si plus aucun poste ne la touche (moveHubLink). Puis un lien par source,
// de la route la plus longue à la plus courte, sur une case libre voisine du conteneur (bout de la route), si possible pas collée à la source.
// La source la plus proche du spawn n'a pas de lien : ses haulers remplissent spawn et extensions, puis le stockage,
// que les liens n'alimentent pas. Un plan d'avant cette règle perd sa dernière case (celle de cette source).
// Pas de case pour le hub : liste vide, rien n'est reposé.
// ponytail: une source seule garde son lien, sans hauler pour le stockage ; à revoir pour les salles à une source.
// ponytail: liens des sources seulement, pas de lien du contrôleur séparé ; à revoir avec les chaînes d'upgraders.
function planLinks(room, plan, costs) {
  const list = sources.list(room);
  const linked = Math.max(1, list.length - 1);
  if (plan.link) {
    plan.link.length = Math.min(plan.link.length, 1 + linked);
    if (!plan.link.length) return;
  }
  if (!plan.hub || plan.hub.storage === undefined) return;
  const routes = room.memory.routes || {};
  if (!plan.link && !list.every((s) => routes[s.id])) return;
  const terrain = room.getTerrain();
  const free = (k) => {
    const x = Math.floor(k / 50);
    const y = k % 50;
    return x >= EDGE && x <= 49 - EDGE && y >= EDGE && y <= 49 - EDGE && terrain.get(x, y) !== TERRAIN_MASK_WALL && costs.get(x, y) === 0;
  };
  const storage = plan.hub.storage;
  const posts = upgraders.posts(room, { pos: new RoomPosition(Math.floor(storage / 50), storage % 50, room.name) });
  if (plan.link) {
    moveHubLink(room, plan, posts, free, costs);
    return;
  }
  const hub = hubLinkCell(storage, posts, free);
  plan.link = [];
  if (hub === undefined) return;
  const take = (k) => {
    plan.link.push(k);
    costs.set(Math.floor(k / 50), k % 50, 255);
  };
  take(hub);
  for (const source of list.slice().sort((a, b) => routes[b.id].length - routes[a.id].length).slice(0, linked)) {
    const box = routes[source.id][routes[source.id].length - 1];
    const src = source.pos.x * 50 + source.pos.y;
    const cell = around(box, 1).filter((k) => k !== src && free(k)).sort((a, b) => (range(a, src) === 1) - (range(b, src) === 1))[0];
    if (cell !== undefined) take(cell);
  }
}

// Test des cases libres : ni mur, ni coût non nul (structure, route gardée, case du plan), ni portée 2 d'une source,
// du minerai ou du contrôleur, ni voisine du hub (postes des upgraders).
function freeCell(room, plan, costs) {
  const terrain = room.getTerrain();
  const avoid = [...sources.list(room), room.controller, ...room.find(FIND_MINERALS)].map((o) => o.pos.x * 50 + o.pos.y);
  const hubCells = plan.hub ? [plan.hub.container, plan.hub.storage].filter((k) => k !== undefined) : [];
  return (k) => {
    const x = Math.floor(k / 50);
    const y = k % 50;
    return x >= EDGE && x <= 49 - EDGE && y >= EDGE && y <= 49 - EDGE && terrain.get(x, y) !== TERRAIN_MASK_WALL && costs.get(x, y) === 0
      && !avoid.some((a) => range(a, k) <= 2) && !hubCells.some((h) => range(h, k) <= 1);
  };
}

// Terminal, extracteur et labs (RCL 6 à 8), ajoutés une fois au plan (plan.terminal, plan.extractor, plan.lab).
// Terminal : première case libre à portée 2 à 4 du stockage. Extracteur : sur le minerai.
// Labs : bloc 4 × 4 libre (LAB_*) le plus proche du stockage dont la diagonale est joignable depuis le stockage ;
// labs d'entrée d'abord, posés aux premiers RCL. Pas de bloc libre : pas de labs.
// ponytail: diagonale des labs sans route, bloc 4 × 4 fixe ; route ou disposition libre si les labs servent beaucoup.
function planExtras(room, plan, costs) {
  if (plan.terminal) return;
  const mineral = room.find(FIND_MINERALS)[0];
  const free = freeCell(room, plan, costs);
  const take = (type, k) => {
    plan[type].push(k);
    costs.set(Math.floor(k / 50), k % 50, 255);
  };
  const storage = plan[STRUCTURE_STORAGE][0];
  plan.extractor = mineral ? [mineral.pos.x * 50 + mineral.pos.y] : [];
  plan.terminal = [];
  plan.lab = [];
  for (let r = 2; r <= 4 && !plan.terminal.length; r++) {
    const k = around(storage, r).find(free);
    if (k !== undefined) take(STRUCTURE_TERMINAL, k);
  }
  const blocks = [];
  for (let x = 2; x <= 44; x++) {
    for (let y = 2; y <= 44; y++) {
      const cell = ([dx, dy]) => (x + dx) * 50 + y + dy;
      if ([...LAB_INPUTS, ...LAB_OUTPUTS, ...LAB_PATH].map(cell).every(free)) blocks.push({ x, y, d: range(storage, cell([1, 1])) });
    }
  }
  const from = new RoomPosition(Math.floor(storage / 50), storage % 50, room.name);
  for (const { x, y } of blocks.sort((a, b) => a.d - b.d).slice(0, 5)) {
    const labs = [...LAB_INPUTS, ...LAB_OUTPUTS].map(([dx, dy]) => (x + dx) * 50 + y + dy);
    const blocked = costs.clone();
    for (const k of labs) blocked.set(Math.floor(k / 50), k % 50, 255);
    const goals = [0, 3].map((d) => ({ pos: new RoomPosition(x + d, y + d, room.name), range: 0 }));
    const result = PathFinder.search(from, goals, { plainCost: 2, swampCost: 10, maxRooms: 1, roomCallback: () => blocked });
    if (result.incomplete) continue;
    for (const k of labs) take(STRUCTURE_LAB, k);
    break;
  }
}

// Cases libres les plus proches du stockage, en damier autour de lui pour laisser passer les créeps,
// sans structure (rempart de porte), hors diagonale de service des labs. Jusqu'à `radius` cases du stockage.
function lateCells(room, plan, costs, radius = MAX_RADIUS) {
  const free = freeCell(room, plan, costs);
  const storage = plan[STRUCTURE_STORAGE][0];
  const even = (k) => (Math.floor(k / 50) + k % 50 + Math.floor(storage / 50) + storage % 50) % 2 === 0;
  // Diagonale de service des labs, retrouvée depuis le premier lab d'entrée : elle n'est pas gardée au plan.
  const input = plan[STRUCTURE_LAB][0];
  const corner = input - LAB_INPUTS[0][0] * 50 - LAB_INPUTS[0][1];
  const labPath = plan[STRUCTURE_LAB].length ? LAB_PATH.map(([dx, dy]) => corner + dx * 50 + dy) : [];
  const cells = [];
  for (let r = 2; r <= radius; r++) {
    cells.push(...around(storage, r).filter((k) => even(k) && free(k) && !labPath.includes(k)
      && !room.lookForAt(LOOK_STRUCTURES, Math.floor(k / 50), k % 50).length));
  }
  return cells;
}

// Spawns suivants (RCL 7 et 8), factory, power spawn, nuker et observer, ajoutés une fois au plan (lateCells).
// plan.spawn commence par les spawns existants. L'énergie d'un spawn vient de toute la salle : le suivant peut être au hub.
// Seuls les spawns sont posés : les autres types restent réservés tant qu'aucun code ne les utilise.
function planLate(room, plan, costs) {
  if (plan[STRUCTURE_SPAWN]) return;
  const cells = lateCells(room, plan, costs);
  plan[STRUCTURE_SPAWN] = room.find(FIND_MY_SPAWNS).map((s) => s.pos.x * 50 + s.pos.y);
  for (const type of LATE) {
    plan[type] = plan[type] || [];
    while (plan[type].length < CONTROLLER_STRUCTURES[type][8] && cells.length) {
      const k = cells.shift();
      plan[type].push(k);
      costs.set(Math.floor(k / 50), k % 50, 255);
    }
  }
}

// Tours des RCL 7 et 8 : déplacées une fois au plan (plan.hubTowers) sur les cases de lateCells. Les 2 premières
// restent au spawn ; les suivantes couvrent le hub, stockage et contrôleur, à l'écart du damier. L'ordre de
// construction de toutes ces cases est ensuite fixé par orderTowers.
// Une tour déjà construite ou en chantier garde sa case.
function planHubTowers(room, plan, costs) {
  if (plan.hubTowers) return;
  plan.hubTowers = true;
  const cells = lateCells(room, plan, costs);
  const towers = plan[STRUCTURE_TOWER];
  for (let i = CONTROLLER_STRUCTURES[STRUCTURE_TOWER][6]; i < towers.length && cells.length; i++) {
    const x = Math.floor(towers[i] / 50);
    const y = towers[i] % 50;
    if (room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y).length) continue;
    if (room.lookForAt(LOOK_STRUCTURES, x, y).some((s) => s.structureType === STRUCTURE_TOWER)) continue;
    const k = cells.shift();
    towers[i] = k;
    costs.set(Math.floor(k / 50), k % 50, 255);
  }
}

// Couverture d'un jeu de tours : dégâts cumulés sur la case la moins bien couverte de `cells`.
function coverage(towers, cells) {
  let worst = Infinity;
  for (const c of cells) worst = Math.min(worst, towers.reduce((sum, t) => sum + defense.towerDamage(range(t, c)), 0));
  return worst;
}

// Ordre de construction des tours, fixé une fois (plan.towerOrder), après planHubTowers : la meilleure paire
// d'abord (RCL 5 et 6), puis à chaque rang la case qui complète le mieux les précédentes. Meilleure = la plus
// forte couverture du cœur (spawns, stockage, terminal), puis de toute la base (extensions et liens compris) :
// une base étalée entre le spawn et le hub n'a plus ses 2 premières tours collées au spawn.
// Les cases ne changent pas, seul leur ordre : la base complète du RCL 8 reste la même.
function orderTowers(plan) {
  if (plan.towerOrder) return;
  plan.towerOrder = true;
  const core = [STRUCTURE_SPAWN, STRUCTURE_STORAGE, STRUCTURE_TERMINAL].flatMap((t) => plan[t] || []);
  const all = [...core, ...[STRUCTURE_EXTENSION, STRUCTURE_LINK].flatMap((t) => plan[t] || [])];
  if (!core.length) return;
  const better = (a, b) => !b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  const score = (towers) => [coverage(towers, core), coverage(towers, all)];
  const rest = plan[STRUCTURE_TOWER].slice();
  const order = [];
  let best;
  for (let i = 0; i < rest.length; i++) {
    for (let j = i + 1; j < rest.length; j++) {
      const s = score([rest[i], rest[j]]);
      if (better(s, best && best.s)) best = { s, pair: [rest[i], rest[j]] };
    }
  }
  if (best) for (const k of best.pair) order.push(...rest.splice(rest.indexOf(k), 1));
  while (rest.length) {
    let pick = 0;
    let top;
    rest.forEach((k, i) => {
      const s = score([...order, k]);
      if (better(s, top)) {
        top = s;
        pick = i;
      }
    });
    order.push(...rest.splice(pick, 1));
  }
  plan[STRUCTURE_TOWER] = order;
}

// Tour construite hors des cases que le RCL autorise (ordre changé par orderTowers) alors que toutes les tours
// permises existent : détruite, la case attendue la remplace au passage suivant. Seulement avec de quoi la
// reconstruire au stockage : la salle reste un temps à une tour de moins. destroy() refuse (ERR_BUSY) tant qu'un
// créep hostile est dans la salle : jamais en pleine attaque.
function moveTowers(room, plan) {
  const allowed = new Set(plan[STRUCTURE_TOWER].slice(0, CONTROLLER_STRUCTURES[STRUCTURE_TOWER][room.controller.level]));
  const towers = room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER });
  if (towers.length < allowed.size) return;
  const stray = towers.find((t) => !allowed.has(t.pos.x * 50 + t.pos.y));
  if (!stray || !room.storage || room.storage.store[RESOURCE_ENERGY] < CONSTRUCTION_COST[STRUCTURE_TOWER]) return;
  stray.destroy();
}

// Pose les structures du plan de ce type que le RCL autorise et qui manquent (ni la structure ni un chantier
// sur la case). S'arrête dès que les places de chantier sont prises.
function buildPlan(room, plan, type) {
  for (const k of plan[type].slice(0, CONTROLLER_STRUCTURES[type][room.controller.level])) {
    const pos = new RoomPosition(Math.floor(k / 50), k % 50, room.name);
    if (pos.lookFor(LOOK_STRUCTURES).some((s) => s.structureType === type)) continue;
    if (pos.lookFor(LOOK_CONSTRUCTION_SITES).length) continue;
    if (place(room, pos, type) === ERR_FULL) return;
  }
}

// Retire les chantiers de ce type pas encore entamés sur ces cases.
function removeSites(positions, type) {
  for (const pos of positions) {
    for (const site of pos.lookFor(LOOK_CONSTRUCTION_SITES)) {
      if (site.my && site.structureType === type && !site.progress) site.remove();
    }
  }
}

// Un seul conteneur à portée `range` de la cible. Un chemin recalculé change de bout : sans ce contrôle,
// un second conteneur serait posé à côté du premier.
// Conteneur déjà construit (ou pas voulu) : les chantiers de conteneur non entamés autour sont retirés ;
// sinon on garde le chantier le plus avancé, ou on en pose un au bout du chemin.
function planContainer(room, target, range, end, wanted) {
  const isContainer = { filter: (s) => s.structureType === STRUCTURE_CONTAINER };
  const built = target.pos.findInRange(FIND_STRUCTURES, range, isContainer).length > 0;
  const sites = target.pos.findInRange(FIND_MY_CONSTRUCTION_SITES, range, isContainer)
    .sort((a, b) => b.progress - a.progress);
  const keep = wanted && !built ? sites.slice(0, 1) : [];
  for (const site of sites) if (!keep.includes(site) && !site.progress) site.remove();
  if (wanted && !built && !sites.length) place(room, end, STRUCTURE_CONTAINER);
}

// Chemin du spawn (ou d'une autre origine) jusqu'à la cible (bout compris), ou undefined ; ses cases passent au coût
// d'une route dans `costs`. Tracé au plus court en cases (PLAN_COSTS) : sur route, chaque case prend 1 tick.
// Le chemin est gardé en mémoire (cases codées x * 50 + y) : le recalculer à chaque passage le ferait dévier
// au gré des nouvelles structures et laisserait des tronçons orphelins. Il n'est recalculé que s'il est bloqué.
// Il est calculé même sans conteneur ni route : le spawner s'en sert pour dimensionner les haulers.
function routePath(room, spawn, target, range, costs) {
  if (!room.memory.routes) room.memory.routes = {};
  const saved = room.memory.routes[target.id];
  let path = saved && saved.map((k) => new RoomPosition(Math.floor(k / 50), k % 50, room.name));
  // Recalculé aussi si son bout n'est plus à portée de la cible (cible déplacée : hub du contrôleur),
  // ou son début plus à côté de l'origine (origine changée : minerai relié au stockage).
  if (!path || path.some((pos) => costs.get(pos.x, pos.y) === 255) || !path[path.length - 1].inRangeTo(target.pos, range)
    || !path[0].inRangeTo(spawn.pos, 1)) {
    const result = PathFinder.search(spawn.pos, { pos: target.pos, range }, {
      plainCost: PLAN_COSTS.plainCost,
      swampCost: PLAN_COSTS.swampCost,
      maxRooms: 1,
      roomCallback: () => costs,
    });
    if (result.incomplete || !result.path.length) return;
    path = result.path;
    room.memory.routes[target.id] = path.map((pos) => pos.x * 50 + pos.y);
  }
  // Les routes suivantes réutilisent celle-ci.
  for (const pos of path) costs.set(pos.x, pos.y, PLAN_COSTS.road);
  return path;
}

// Chemin du spawn jusqu'à la cible (routePath), terminé par un conteneur si `withContainer`. Renvoie le chemin
// sans son bout (les cases de la route, posée ensuite par planRoad), ou undefined.
function planRoute(room, spawn, target, range, costs, withContainer) {
  let path = routePath(room, spawn, target, range, costs);
  if (!path) return;
  path = path.slice();
  const end = path.pop();
  planContainer(room, target, range, end, withContainer);
  return path;
}

// Routes de service du damier : cases libres des diagonales dx - dy ≡ 1 (mod 4) autour du spawn. Toute case
// du damier ((dx + dy) pair) touche par un côté une case de ces diagonales : les haulers remplissent extensions
// et tours depuis la route. Seules les cases voisines d'une extension ou d'une tour déjà construite sont renvoyées
// (route posée au RCL de ce qu'elle dessert), et seulement si rien n'y est prévu (coût nul : ni structure,
// ni route, ni case du plan).
function serviceRoads(room, spawn, costs) {
  const terrain = room.getTerrain();
  const roads = new Map();
  for (const s of room.find(FIND_MY_STRUCTURES, {
    filter: (o) => o.structureType === STRUCTURE_EXTENSION || o.structureType === STRUCTURE_TOWER,
  })) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = s.pos.x + dx;
      const y = s.pos.y + dy;
      const v = x - spawn.pos.x - (y - spawn.pos.y);
      if (((v % 4) + 4) % 4 !== 1 || x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (terrain.get(x, y) === TERRAIN_MASK_WALL || costs.get(x, y) !== 0) continue;
      roads.set(x * 50 + y, new RoomPosition(x, y, room.name));
    }
  }
  return [...roads.values()];
}

// Route sur les cases du chemin ; sans route voulue, les chantiers de route pas encore entamés sont retirés.
function planRoad(room, path, withRoad) {
  if (!withRoad) removeSites(path, STRUCTURE_ROAD);
  else for (const pos of path) place(room, pos, STRUCTURE_ROAD);
}

// Chantiers de route d'une salle distante visible, sur les cases du chemin (x * 50 + y), depuis le bout côté source :
// le remoteBuilder y prend son énergie. MAX_REMOTE_SITES actifs au plus par salle ; `posted` compte aussi ceux posés
// pendant ce passage (find ne les voit qu'au tick suivant).
function planRemoteRoad(name, cells, posted) {
  const remote = Game.rooms[name];
  if (!remote) return;
  const isRoad = (o) => o.structureType === STRUCTURE_ROAD;
  if (posted[name] === undefined) posted[name] = remote.find(FIND_MY_CONSTRUCTION_SITES, { filter: isRoad }).length;
  for (const k of cells.slice().reverse()) {
    if (posted[name] >= MAX_REMOTE_SITES || budget <= 0) return;
    const x = Math.floor(k / 50);
    const y = k % 50;
    if (remote.lookForAt(LOOK_STRUCTURES, x, y).some(isRoad) || remote.lookForAt(LOOK_CONSTRUCTION_SITES, x, y).length) continue;
    if (remote.createConstructionSite(x, y, STRUCTURE_ROAD) === OK) {
      posted[name]++;
      budget--;
    }
  }
}

// Coupe minimale entre la base et les sorties, calculée une fois (plan.cut) quand le plan est complet : toutes les cases
// du plan à CUT_MARGIN cases près, sources et contrôleur à 1 case (mineurs et upgraders). Le minerai reste dehors :
// souvent loin de la base, il tirait la coupe jusqu'au bord de la salle, hors de portée utile des tours.
// Coût d'une case selon les dégâts des 2 premières tours du plan (CUT_TOWER_EXPONENT) : murs au plus près des tours.
// L'ancienne ceinture n'est pas reprise : ses murs restent en place sans être réparés, ses remparts disparaissent.
// Portes (plan.doors) : un rempart s'use et coûte en réparation, un mur non. Seulement ce qu'il faut pour relier la base
// à chaque côté de la salle (minCut.gates), d'abord par les cases forcément en rempart (routes), puis les remparts
// construits, puis les cases sans mur.
// Tous les côtés sont fermés, même ceux qui mènent à une de nos salles : nos créeps passent nos remparts, et E24S3
// (prise le 2026-11-25) est devenue le couloir d'attaque de deadlydd vers E25S3 dès le lendemain.
// Coupe d'une version qui laissait ouverts ces côtés (plan.open) : recalculée si une sortie est joignable depuis
// la base sans la traverser, et plan.clear demande de démolir ses anciens murs (buildCut).
function planCut(room, plan, costs) {
  const terrain = room.getTerrain();
  const walkable = (x, y) => terrain.get(x, y) !== TERRAIN_MASK_WALL;
  const key = (s) => s.pos.x * 50 + s.pos.y;
  const barriers = room.find(FIND_STRUCTURES, { filter: (s) => isBarrier(s.structureType) });
  if (plan.open && plan.open.length && plan.cut && leaks(room)) {
    delete plan.cut;
    delete plan.doors;
    delete room.memory.swapBarrier;
    plan.clear = true;
  }
  delete plan.open;
  const skip = [STRUCTURE_EXTRACTOR, 'cut', 'doors'];
  const cells = Object.entries(plan).filter(([type, v]) => Array.isArray(v) && !skip.includes(type)).flatMap(([, v]) => v);
  if (plan.hub) cells.push(plan.hub.container);
  const anchors = [...sources.list(room), room.controller];
  if (!plan.cut) {
    const base = new Set();
    const guard = (k, margin) => {
      for (let x = Math.floor(k / 50) - margin; x <= Math.floor(k / 50) + margin; x++) {
        for (let y = k % 50 - margin; y <= k % 50 + margin; y++) {
          if (x >= 0 && x < 50 && y >= 0 && y < 50 && walkable(x, y)) base.add(x * 50 + y);
        }
      }
    };
    for (const k of cells) guard(k, CUT_MARGIN);
    for (const o of anchors) guard(key(o), 1);
    const towers = plan[STRUCTURE_TOWER].slice(0, CONTROLLER_STRUCTURES[STRUCTURE_TOWER][6]);
    const best = towers.length * TOWER_POWER_ATTACK;
    plan.cut = minCut(walkable, base, (x, y) => {
      const damage = towers.reduce((sum, t) => sum + defense.towerDamage(range(t, x * 50 + y)), 0);
      return damage ? Math.max(1, Math.round(Math.pow(best / damage, CUT_TOWER_EXPONENT))) : 1;
    });
  }
  if (moveOffCut(room, plan, costs)) delete plan.doors;
  if (plan.doors) return;
  // Plan d'avant plan.doors : ses portes (une par tronçon) sont oubliées, buildCut remet des murs à la place des inutiles.
  delete plan.gates;
  const sites = room.find(FIND_MY_CONSTRUCTION_SITES, { filter: (s) => isBarrier(s.structureType) });
  const walls = new Set([...barriers, ...sites].filter((s) => s.structureType === STRUCTURE_WALL).map(key));
  const ramparts = new Set(barriers.filter((s) => s.structureType === STRUCTURE_RAMPART).map(key));
  const routed = plan.cut.filter((k) => !walls.has(k) && costs.get(Math.floor(k / 50), k % 50) !== 0);
  plan.doors = minCut.gates(walkable, plan.cut,
    [...routed, ...plan.cut.filter((k) => ramparts.has(k)), ...plan.cut.filter((k) => !walls.has(k))],
    (k) => cells.includes(k) || anchors.some((o) => range(key(o), k) <= 1));
}

// Cases du plan tombées dans la coupe (plan d'avant EDGE), sans structure ni chantier de leur type : déplacées sur
// la case libre intérieure la plus proche du stockage (lateCells, sans limite de rayon : la base est souvent pleine
// à MAX_RADIUS). Un rempart de moins à entretenir par case, buildCut y remet un mur. Vrai si une case a bougé
// (portes à recalculer).
function moveOffCut(room, plan, costs) {
  const cut = new Set(plan.cut);
  const inside = defense.insideCells(room);
  if (!inside || ![...PLANNED, ...EXTRA].some((type) => (plan[type] || []).some((k) => cut.has(k)))) return false;
  const free = lateCells(room, plan, costs, 49).filter((k) => inside.has(k) && !cut.has(k));
  let moved = false;
  for (const type of [...PLANNED, ...EXTRA]) {
    const list = plan[type] || [];
    for (let i = 0; i < list.length && free.length; i++) {
      const x = Math.floor(list[i] / 50);
      const y = list[i] % 50;
      if (!cut.has(list[i]) || [...room.lookForAt(LOOK_STRUCTURES, x, y), ...room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y)]
        .some((s) => s.structureType === type)) continue;
      costs.set(x, y, 0);
      list[i] = free.shift();
      costs.set(Math.floor(list[i] / 50), list[i] % 50, 255);
      moved = true;
    }
  }
  return moved;
}

// Vrai si une case de sortie (bord de la salle) est joignable depuis la base sans traverser la coupe (defense.insideCells).
function leaks(room) {
  const cells = defense.insideCells(room);
  return !!cells && [...cells].some((k) => {
    const x = Math.floor(k / 50);
    const y = k % 50;
    return x === 0 || x === 49 || y === 0 || y === 49;
  });
}

// Pose les barrières manquantes de la coupe : mur, ou rempart sur les portes, les routes et les cases prévues
// pour une structure (coût non nul), qu'un mur bloquerait. Barrière du mauvais type (mur sur une porte, rempart ailleurs
// sans raison) : un chantier est retiré ; une structure est signalée (room.memory.swapBarrier, une à la fois) et le builder
// la remplace une fois sur place, pour ne pas ouvrir la base en attendant. Un mur compte 255 dans costs : coût non lu pour lui.
// Coupe recalculée (plan.clear) : une fois chaque case fermée par une barrière d'au moins defense.VITAL_RAMPART_FLOOR PV,
// les murs hors coupe (ancienne coupe, murs d'un ancien propriétaire) sont démolis, ils barraient le passage. Fermée
// seulement à 1 PV, la base aurait perdu ses murs de 120 000 PV pour des murs neufs. Pas ceux du bord (murs
// indestructibles des zones novices).
function buildCut(room, plan, costs) {
  let closed = true;
  for (const k of plan.cut) {
    const pos = new RoomPosition(Math.floor(k / 50), k % 50, room.name);
    const barrier = pos.lookFor(LOOK_STRUCTURES).find((s) => isBarrier(s.structureType));
    const site = pos.lookFor(LOOK_CONSTRUCTION_SITES).find((s) => isBarrier(s.structureType));
    const door = plan.doors.includes(k);
    const free = costs.get(pos.x, pos.y) === 0;
    const current = barrier || site;
    if (!barrier || barrier.hits < defense.VITAL_RAMPART_FLOOR) closed = false;
    if (!current) {
      place(room, pos, !free || door ? STRUCTURE_RAMPART : STRUCTURE_WALL);
      continue;
    }
    if (current.structureType === STRUCTURE_WALL ? !door : door || !free) continue;
    if (!barrier) {
      site.remove();
      // Nouveau passage du planner au tick suivant : la case ne reste pas sans chantier.
      blocked = true;
    } else if (!room.memory.swapBarrier) {
      room.memory.swapBarrier = { k, type: door ? STRUCTURE_RAMPART : STRUCTURE_WALL };
    }
  }
  if (!plan.clear || !closed) return;
  const cut = new Set(plan.cut);
  const old = room.find(FIND_STRUCTURES, {
    filter: (s) => s.structureType === STRUCTURE_WALL && s.hits && !cut.has(s.pos.x * 50 + s.pos.y)
      && s.pos.x > 0 && s.pos.x < 49 && s.pos.y > 0 && s.pos.y < 49,
  });
  // Refusé tant qu'un hostile est dans la salle : repris au passage suivant.
  if (old.every((s) => s.destroy() === OK)) delete plan.clear;
}

// Remparts sur les structures vitales (CORE) dès qu'une tour existe pour les entretenir, stockage ou non : un attaquant
// qui passe la coupe ne les détruit pas d'emblée, et une salle reprise (E24S3) protège tour et spawn avant sa coupe.
function coverCore(room) {
  const core = room.find(FIND_MY_STRUCTURES, { filter: (o) => CORE.includes(o.structureType) });
  if (!core.some((s) => s.structureType === STRUCTURE_TOWER)) return;
  for (const s of core) {
    if (!s.pos.lookFor(LOOK_STRUCTURES).some((o) => o.structureType === STRUCTURE_RAMPART)) place(room, s.pos, STRUCTURE_RAMPART);
  }
}

// Retire les chantiers restés à 0 de progression plus de SITE_TTL ticks, sur tout le compte.
// Memory.sites garde le tick où chaque chantier a été vu pour la première fois : âge pour ce retrait,
// et ordre de construction des builders (les plus anciens d'abord).
function removeStaleSites() {
  const seen = Memory.sites = Memory.sites || {};
  for (const id in seen) {
    if (!Game.constructionSites[id]) delete seen[id];
  }
  for (const id in Game.constructionSites) {
    const site = Game.constructionSites[id];
    if (!seen[id]) {
      seen[id] = Game.time;
    } else if (!site.progress && Game.time - seen[id] > SITE_TTL && site.remove() === OK) {
      delete seen[id];
    }
  }
}

module.exports.run = function () {
  // Tous les INTERVAL ticks, et dès qu'une salle change de RCL : ses nouvelles structures sont posées aussitôt.
  // Aussi dès qu'une place se libère dans une salle dont un chantier attend.
  // Après un reset du global, chaque salle est replanifiée une fois.
  const due = Game.time % INTERVAL === 0;
  if (due) removeStaleSites();
  const rooms = Object.values(Game.rooms).filter((room) => room.controller && room.controller.my
    && (due || plannedLevel[room.name] !== room.controller.level
      || (waiting[room.name] && activeSites(room) < MAX_ACTIVE_SITES)));
  if (!rooms.length) return;
  // Game.constructionSites ne compte pas les chantiers posés pendant le tick : décompte local.
  budget = MAX_CONSTRUCTION_SITES - SITE_MARGIN - Object.keys(Game.constructionSites).length;
  const planRoom = (room) => {
    plannedLevel[room.name] = room.controller.level;
    slots = MAX_ACTIVE_SITES - activeSites(room);
    blocked = false;
    waiting[room.name] = false;
    const spawn = sources.mainSpawn(room);
    // Spawn perdu (salle rasée) : son chantier est reposé à sa place du plan, sinon les pioneers n'ont rien à construire
    // et la salle ne repart jamais (E24S3, 2026-11-26). Sans plan, c'est l'expansion qui le pose (expansion.placeSpawn).
    // Tours du plan aussi, avec leurs remparts (coverCore) : la salle reprise se défend avant d'avoir son spawn.
    if (!spawn) {
      const k = room.memory.plan && room.memory.plan.spawn && room.memory.plan.spawn[0];
      if (k !== undefined) room.createConstructionSite(Math.floor(k / 50), k % 50, STRUCTURE_SPAWN);
      if (room.memory.plan) buildPlan(room, room.memory.plan, STRUCTURE_TOWER);
      coverCore(room);
      return;
    }

    // Plan d'avant le hub : refait (les structures construites sont reprises), avant costMatrix qui en bloquerait les cases.
    if (room.memory.plan && !('hub' in room.memory.plan)) delete room.memory.plan;
    const costs = costMatrix(room);
    const plan = basePlan(room, spawn, costs);
    planCorners(room, spawn, plan, costs);
    // Dans l'ordre de priority : les places libres vont d'abord aux structures prioritaires.
    const types = PLANNED.slice().sort((a, b) => priority(room, a) - priority(room, b));
    for (const type of types) buildPlan(room, plan, type);
    // Pas de conteneur au RCL 1 : le passage au RCL 2 ne coûte que 200 énergie, un conteneur 5000.
    // Les mineurs posent l'énergie au sol en attendant.
    const containers = room.controller.level >= CONTAINER_MIN_RCL;
    const extensions = room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_EXTENSION });
    const extensionsDone = extensions.length >= CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level];
    // Routes dès le RCL ROAD_MIN_RCL, ou plus tôt une fois la salle équipée : extensions et conteneurs
    // (un par source et celui du contrôleur) construits, aucun autre chantier en cours.
    const builtContainers = room.find(FIND_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_CONTAINER });
    const otherSites = room.find(FIND_MY_CONSTRUCTION_SITES, { filter: (s) => s.structureType !== STRUCTURE_ROAD });
    const roads = room.controller.level >= ROAD_MIN_RCL || (containers && extensionsDone && !otherSites.length
      && builtContainers.length >= sources.list(room).length + 1);
    const paths = sources.list(room).map((source) => planRoute(room, spawn, source, 1, costs, containers));
    // Route jusqu'à la case du conteneur du hub (dépôt des upgraders), conteneur posé une fois toutes les extensions
    // du RCL construites : la capacité passe avant. Stockage du hub construit : il devient le dépôt et le conteneur
    // est détruit (l'énergie restante tombe dans sa ruine, que les haulers ramassent).
    const hub = plan.hub;
    if (hub) {
      const pos = new RoomPosition(Math.floor(hub.container / 50), hub.container % 50, room.name);
      const stored = !!room.storage && room.storage.pos.x * 50 + room.storage.pos.y === hub.storage;
      paths.push(planRoute(room, spawn, { id: room.controller.id, pos }, 0, costs, containers && extensionsDone && !stored));
      const box = stored && pos.lookFor(LOOK_STRUCTURES).find((s) => s.structureType === STRUCTURE_CONTAINER);
      if (box) box.destroy();
    }
    // Liens (RCL 5), une fois les routes connues : ils passent avant les routes dans les places libres.
    planLinks(room, plan, costs);
    if (plan.link) buildPlan(room, plan, STRUCTURE_LINK);
    planExtras(room, plan, costs);
    // Un seul lab, celui du boost des upgraders (voir boost), posé avec le terminal et des crédits au-dessus de la réserve :
    // le premier lab de sortie du bloc, les labs d'entrée restent libres pour les réactions.
    // ponytail: les autres labs du plan restent réservés sans être posés tant qu'aucune réaction n'est codée.
    if (plan.lab && plan.lab.length > LAB_INPUTS.length && boost.wanted(room)) {
      buildPlan(room, { [STRUCTURE_LAB]: [plan.lab[LAB_INPUTS.length]] }, STRUCTURE_LAB);
    }
    planLate(room, plan, costs);
    planHubTowers(room, plan, costs);
    orderTowers(plan);
    moveTowers(room, plan);
    buildPlan(room, plan, STRUCTURE_SPAWN);
    buildPlan(room, plan, STRUCTURE_EXTRACTOR);
    const mineral = room.find(FIND_MINERALS)[0];
    // Terminal seulement avec du minerai à vendre : 100 000 d'énergie, et son chantier bloque les nouveaux upgraders.
    if (mineral && room.storage && room.storage.store[mineral.mineralType]) buildPlan(room, plan, STRUCTURE_TERMINAL);
    // Chemin du minerai depuis le stockage (le terminal est à côté), sinon le spawn ; route une fois l'extracteur construit,
    // pour les allers-retours du mineralHauler.
    const minePath = mineral && planRoute(room, room.storage || spawn, mineral, 1, costs,
      CONTROLLER_STRUCTURES[STRUCTURE_EXTRACTOR][room.controller.level] > 0);
    if (minePath && mineral.pos.lookFor(LOOK_STRUCTURES).some((s) => s.structureType === STRUCTURE_EXTRACTOR)) paths.push(minePath);
    // Routes après tous les conteneurs : elles passent en dernier dans les places libres.
    for (const path of paths) if (path) planRoad(room, path, roads);
    // Routes de service des extensions et tours, après les routes principales.
    if (roads) planRoad(room, serviceRoads(room, spawn, costs), true);
    // Routes des sources distantes (remoteMining.roads), en même temps que celles de la salle :
    // la partie dans la salle passe par planRoad (places et priorité des chantiers), le reste par planRemoteRoad.
    if (roads) {
      const posted = {};
      for (const path of remoteMining.roads(room, costs)) {
        for (const name in path) {
          const cells = path[name];
          if (name === room.name) planRoad(room, cells.map((k) => new RoomPosition(Math.floor(k / 50), k % 50, name)), true);
          else planRemoteRoad(name, cells, posted);
        }
      }
    }
    // Murs seulement une fois une tour construite (elle seule les entretient) et le stockage aussi (RCL 4) :
    // avant, les remonter à leur plafond prendrait l'essentiel de l'énergie de la salle.
    if (room.storage
      && room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER }).length) {
      planCut(room, plan, costs);
      buildCut(room, plan, costs);
    }
    coverCore(room);
    waiting[room.name] = blocked;
  };
  // Une salle en erreur ne doit pas empêcher de planifier les autres.
  for (const room of rooms) attempt(`planner ${room.name}`, () => planRoom(room));
};

module.exports.priority = priority;
module.exports.orderTowers = orderTowers;
module.exports.hubLinkCell = hubLinkCell;
