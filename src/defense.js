const { attempt } = require('./errors');

// Parties qui rendent un créep hostile dangereux (les éclaireurs ne déclenchent rien).
// WORK chez l'Invader, et chez un joueur seulement sans CARRY (démanteleur) : avec CARRY, c'est presque toujours
// un mineur ou un réparateur de passage, et le viser risque une guerre (tours, amélioration en pause, pixels bloqués).
// Le 2026-11-26, 6 démanteleurs de deadlydd (25 WORK, 25 MOVE) ont rasé E24S3 sans que la tour les vise.
const DANGEROUS = [ATTACK, RANGED_ATTACK, HEAL, CLAIM];
const INVADER = 'Invader';
// Joueurs amis : nos créeps n'entrent pas dans leurs salles, sauf l'éclaireur (voir intel). Leurs créeps armés restent des menaces chez nous.
const FRIENDS = ['vKDeath'];
// ponytail: plafond fixe des murs et remparts, à ajuster selon le budget énergie de la salle.
// 50 000 par RCL, plafonné à 150 000 dès le RCL 3 : un casseur Invader (4 WORK, 2 ATTACK, ~260 PV/tick) hors de portée
// utile des tours met ~580 ticks à percer un mur (280 à 60 000) ; 300 000 coûtaient ~64 k d'énergie de plus au RCL 6.
const WALL_HITS_PER_RCL = 50000;
const WALL_HITS_MAX = 150000;
// Au RCL 7 et 8, plafond relevé contre les joueurs : 6 démanteleurs à 25 WORK (7 500 PV/tick, deadlydd le 2026-11-26)
// perçaient une case de 120 000 en 16 ticks, 67 à 500 000. Depuis 120 000, la coupe de E25S3 (31 cases) et ses
// 11 remparts vitaux demandent ~16 M de PV, ~160 000 d'énergie, montés par le builder d'entretien (REPAIR_BUILDER_UNITS).
const WALL_HITS_LATE = { 7: 500000, 8: 2000000 };
// Pied de guerre (exposed) : coupe montée au plafond du RCL 8 dès le RCL 7. Contre deux démanteleurs boostés
// (7 200 PV/tick, deadlydd le 2026-11-27), une case de 2 M tient ~280 ticks au lieu de ~70 à 500 000.
// Gardé pour de bon dès qu'un raid de joueur est vu (room.memory.besieged) : le 2026-11-30, revenue à 500 000 après
// la recharge, la coupe d'E25S3 laissait un mur entamé à 449 000 (au-dessus de 0,8 × la cible, donc plus réparé) quand
// ses voisins tenaient 1,6 M ; deadlydd l'a percé en ~150 ticks avec un démanteleur T3.
// ponytail: drapeau jamais levé ; l'effacer après une longue paix si l'entretien à 2 M coûte trop.
const WALL_HITS_WAR = 2000000;
// Sous cette énergie au stockage, murs et remparts attendent (sauf rempart mourant) : de quoi remplir les tours
// plusieurs fois pendant une attaque. La sécurité passe avant l'amélioration : au-dessus, ils sont réparés.
const DEFENSE_RESERVE = 5000;
// Les tours ne réparent qu'en dessous de cette fraction de la cible : pas d'énergie gaspillée pour quelques points.
const REPAIR_RATIO = 0.8;
// Défenseurs au plus par salle : au-delà, le mode sans échec prend le relais.
const MAX_DEFENDERS = 4;
// Un claimer hostile à cette portée du contrôleur déclenche le mode sans échec : marge pour l'activer avant qu'il frappe.
const CLAIMER_ALERT_RANGE = 5;
// Hostile que tours et défenseurs tuent en ce nombre de ticks au plus : ne déclenche pas le mode sans échec, gardé pour
// un vrai danger. Au-delà, 2 démanteleurs boostés (7 200 PV/tick, 2026-11-27) percent un rempart vital au plancher
// (VITAL_RAMPART_FLOOR) en ~7 ticks.
const SAFE_MODE_GRACE = 5;
// Ticks entre deux recherches de la structure à réparer : parcourir toute la salle (murs compris) coûte cher.
const REPAIR_SCAN_INTERVAL = 10;
// Rempart à ce nombre de PV ou moins : réparé avant tout le reste, sinon le decay le détruit (un rempart neuf
// n'a que 1 PV) pendant que la tour fait la tournée des murs au même ratio.
const RAMPART_DYING = 2 * RAMPART_DECAY_AMOUNT;
// Rempart d'une structure vitale ou de la coupe sous ce plancher : réparé par les tours à toute portée, avant le reste
// (sinon un rempart de la coupe hors de TOWER_OPTIMAL_RANGE reste vers RAMPART_DYING, au gré du decay).
// Le decay retire autant de PV à tout niveau : tenir ce plancher ne coûte que sa montée initiale.
// Un attaquant qui passe la coupe ne le perce pas d'emblée (~550 ticks pour un Invader hybride à ~90 dégâts/tick).
const VITAL_RAMPART_FLOOR = 50000;

// Vigilance (vigil) : dès ce RCL, des gardiens au contact (rôle warden) tiennent la coupe quand le mode sans échec
// n'est pas disponible. Plus tôt, le corps est trop petit et la salle trop pauvre pour les payer en continu.
const VIGIL_RCL = 7;
// Ticks avant la fin du mode sans échec où la vigilance commence : de quoi créer les gardiens (144 ticks de spawn chacun)
// et acheter puis porter au lab leur boost.
const VIGIL_LEAD = 1000;

// Structures dont la perte déclenche le mode sans échec (lastResort).
const VITAL = [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL];

// Structures qui ne justifient pas un rempart sur leur case.
const UNCOVERED = [STRUCTURE_WALL, STRUCTURE_RAMPART, STRUCTURE_ROAD, STRUCTURE_CONTAINER];

// Portée de RANGED_ATTACK : un défenseur posté sur un rempart tire sur un hostile à cette portée.
const DEFENDER_RANGE = 3;

// Intérieur de la coupe par salle ({ cut, cells }), gardé jusqu'au reset du global, recalculé si plan.cut change.
const insideCache = {};
// Côtés de sortie protégés par chaque case de la coupe, par salle ({ cut, sides }), comme insideCache.
const sidesCache = {};
// Structure à réparer par salle et tick de la dernière recherche, gardés jusqu'au reset du global.
const repairCache = {};
// Cible commune des tours et des défenseurs, par salle, recalculée à chaque tick.
const targetCache = {};
// Cases de poste des gardiens par salle ({ cut, cells }), comme insideCache.
const postCache = {};
// Cases bloquées et remparts par salle ({ time, blocked, ramparts }), recalculés à chaque tick (voir layout).
const layoutCache = {};
// Distance minimale (en cases) entre un poste de gardien et toute case hors des murs : hors de portée de RANGED_ATTACK (3)
// d'un tireur collé à la coupe, une case de marge pour le placement à portée 1 du poste.
const POST_MARGIN = 5;

// Vrai si le créep hostile est dangereux (voir DANGEROUS).
function dangerous(c) {
  const types = c.body.map((p) => p.type);
  if (types.some((t) => DANGEROUS.includes(t))) return true;
  return types.includes(WORK) && (c.owner.username === INVADER || !types.includes(CARRY));
}

// Hostiles dangereux présents dans la salle.
function threats(room) {
  return room.find(FIND_HOSTILE_CREEPS, { filter: dangerous });
}

// Points de vie visés à la réparation : les murs et remparts sont plafonnés selon le RCL, puis à WALL_HITS_MAX
// (WALL_HITS_LATE aux RCL 7 et 8).
function repairTarget(s) {
  if (s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART) return s.hitsMax;
  const level = s.room.controller.level;
  if (level >= VIGIL_RCL && (exposed(s.room) || s.room.memory.besieged)) {
    return Math.min(s.hitsMax, Math.max(WALL_HITS_WAR, WALL_HITS_LATE[level]));
  }
  return Math.min(s.hitsMax, WALL_HITS_LATE[level] || Math.min(WALL_HITS_PER_RCL * level, WALL_HITS_MAX));
}

// Structure la plus abîmée par rapport à sa cible (sous REPAIR_RATIO), ou null ; un rempart sous RAMPART_DYING d'abord,
// puis les autres structures, puis les remparts, puis les murs, qui ne s'usent pas.
// Remparts après les structures : loin de leur plafond (150 000 PV dès le RCL 3), ils ont toujours le pire ratio, et les tours
// ne les réparent qu'à TOWER_OPTIMAL_RANGE : un rempart lointain bloquait toute réparation des routes, que les builders
// devaient alors rattraper au lieu de construire. Un mur n'est renvoyé que si rien d'autre n'est à réparer (voir secure).
// Murs hors de la coupe (room.memory.plan.cut) ignorés : ils ne s'usent pas, l'ancienne ceinture reste telle quelle.
// Remparts hors de la coupe ignorés aussi, s'ils ne couvrent pas une structure : ils disparaissent avec le decay.
// Stockage sous DEFENSE_RESERVE : murs et remparts attendent, sauf rempart mourant, pour garder l'énergie des tours.
// Murs et remparts de la coupe tournés vers des sorties calmes (room.memory.quietSides, voir quiet) ignorés aussi,
// sauf rempart mourant : ils restent debout sans être montés.
// La cible est reprise jusqu'à la prochaine recherche, qui a lieu tous les REPAIR_SCAN_INTERVAL ticks et prend
// la pire structure : un mur s'arrête donc vers REPAIR_RATIO de sa cible, dès qu'un autre est plus abîmé.
// Structures hors des murs ignorées tant qu'un hostile dangereux est dans la salle (voir unsafe).
function damagedStructure(room) {
  const outside = (o) => unsafe(room, o.pos);
  const cached = repairCache[room.name];
  if (cached && Game.time - cached.time < REPAIR_SCAN_INTERVAL) {
    if (!cached.id) return null;
    const target = Game.getObjectById(cached.id);
    if (target && target.hits < repairTarget(target) && !outside(target)) return target;
  }
  // Pire structure hors murs, et pire mur : chacun sous REPAIR_RATIO de sa cible.
  const worst = {
    other: { ratio: REPAIR_RATIO, s: null },
    rampart: { ratio: REPAIR_RATIO, s: null },
    wall: { ratio: REPAIR_RATIO, s: null },
  };
  const saving = room.storage && room.storage.store[RESOURCE_ENERGY] < DEFENSE_RESERVE;
  const planned = room.memory.plan && room.memory.plan.cut;
  const cut = new Set(planned);
  const structures = room.find(FIND_STRUCTURES);
  const key = (s) => s.pos.x * 50 + s.pos.y;
  const covered = new Set(structures.filter((s) => !UNCOVERED.includes(s.structureType)).map(key));
  const idle = quiet(room);
  for (const s of structures) {
    // Saison 12 : nœud de terminal neutre, irréparable (il se répare seul) ; une tour s'y bloquerait.
    // Chaîne en dur : STRUCTURE_TERMINAL_NODE n'existe pas hors saison (ReferenceError).
    if (outside(s) || s.structureType === 'terminalNode') continue;
    if (s.structureType === STRUCTURE_WALL && !cut.has(key(s))) continue;
    if (planned && s.structureType === STRUCTURE_RAMPART && !cut.has(key(s)) && !covered.has(key(s))) continue;
    const dying = s.structureType === STRUCTURE_RAMPART && s.hits <= RAMPART_DYING;
    const barrier = s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART;
    if (!dying && barrier && (saving || idle.has(key(s)))) continue;
    const ratio = dying ? -1 : s.hits / repairTarget(s);
    let slot = worst.other;
    if (s.structureType === STRUCTURE_WALL) slot = worst.wall;
    else if (s.structureType === STRUCTURE_RAMPART && !dying) slot = worst.rampart;
    if (s.hitsMax && ratio < slot.ratio) {
      slot.ratio = ratio;
      slot.s = s;
    }
  }
  const damaged = worst.other.s || worst.rampart.s || worst.wall.s;
  repairCache[room.name] = { id: damaged && damaged.id, time: Game.time };
  return damaged;
}

// Vrai si la salle est sûre et ses chantiers finis : aucun hostile dangereux dans les murs (intruders, hors mode
// sans échec), aucun chantier. Sinon l'amélioration attend (voir upgrader.paused) : l'énergie va d'abord aux builders
// et aux tours. Un hostile resté dehors (drainer au bord) n'atteint aucune structure (CUT_MARGIN du planner).
// Les réparations ne la bloquent pas : murs et remparts restent presque toujours sous leur cible, la salle ne serait
// jamais prête ; les tours et un builder les montent en parallèle de l'amélioration.
// Les chantiers de route non plus : le planner en pose sans cesse (routes de la salle, routes distantes), et la pause
// sans builder pour les finir laissait la salle sans upgrader (E57S44, 2026-12-02 : 3 routes, 0 upgrader, rétrogradation à 25 %).
function secure(room) {
  if (!room.controller.safeMode && intruders(room).length) return false;
  return !room.find(FIND_MY_CONSTRUCTION_SITES, { filter: (s) => s.structureType !== STRUCTURE_ROAD }).length;
}

// Dégâts d'une tour à `range` : TOWER_POWER_ATTACK jusqu'à TOWER_OPTIMAL_RANGE, puis baisse linéaire
// jusqu'à TOWER_FALLOFF (75 %) de perte à TOWER_FALLOFF_RANGE et au-delà.
function towerDamage(range) {
  const r = Math.min(Math.max(range, TOWER_OPTIMAL_RANGE), TOWER_FALLOFF_RANGE);
  return TOWER_POWER_ATTACK * (1 - TOWER_FALLOFF * (r - TOWER_OPTIMAL_RANGE) / (TOWER_FALLOFF_RANGE - TOWER_OPTIMAL_RANGE));
}

// Tours qui ont de quoi tirer.
function loadedTowers(room) {
  return room.find(FIND_MY_STRUCTURES, {
    filter: (s) => s.structureType === STRUCTURE_TOWER && s.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST,
  });
}

// Dégâts estimés de toutes les tours sur `creep` à ce tick.
function salvo(towers, creep) {
  return towers.reduce((sum, t) => sum + towerDamage(t.pos.getRangeTo(creep)), 0);
}

// Dégâts par tick des parties `type` actives de `c` pour `action`, boosts compris.
function partDamage(c, type, action, power) {
  return c.body.reduce((sum, p) => sum + (p.type === type && p.hits
    ? power * (p.boost ? BOOSTS[type][p.boost][action] : 1) : 0), 0);
}

// Dégâts des défenseurs à portée de `creep` (tir à portée 3) et des gardiens à son contact, boosts compris :
// comptés avec la salve, sinon les tours restent muettes face à un soigneur que tours et défenseurs ensemble
// pourraient battre.
function defenderDamage(creep) {
  return creep.pos.findInRange(FIND_MY_CREEPS, 3, { filter: (c) => c.memory.role === 'defender' || c.memory.role === 'warden' })
    .reduce((sum, c) => sum + (c.memory.role === 'warden'
      ? (c.pos.isNearTo(creep) ? partDamage(c, ATTACK, 'attack', ATTACK_POWER) : 0)
      : partDamage(c, RANGED_ATTACK, 'rangedAttack', RANGED_ATTACK_POWER)), 0);
}

// Part des dégâts que `h` encaisse : celle de sa TOUGH boostée active la plus résistante (XGHO2 : 0,3), 1 sans.
// ponytail: la réserve de PV des TOUGH est ignorée (une fois détruites, les dégâts sont pleins) ; la compter si les tours
// restent muettes face à un hostile qu'elles auraient tué.
function toughFactor(h) {
  return h.body.reduce((f, p) => (p.type === TOUGH && p.hits && p.boost ? Math.min(f, BOOSTS[TOUGH][p.boost].damage) : f), 1);
}

// Soin par tick que les hostiles peuvent rendre à `target` : HEAL_POWER au contact (lui-même compris),
// RANGED_HEAL_POWER à portée 3, boosts compris.
function hostileHeal(target, hostiles) {
  let heal = 0;
  for (const h of hostiles) {
    const range = h.pos.getRangeTo(target);
    if (range > 3) continue;
    for (const p of h.body) {
      if (p.type !== HEAL || !p.hits) continue;
      const boost = p.boost ? BOOSTS[HEAL][p.boost].heal : 1;
      heal += (range <= 1 ? HEAL_POWER : RANGED_HEAL_POWER) * boost;
    }
  }
  return heal;
}

// Vrai si les tours (et `extra` dégâts/tick sans coût d'énergie, ceux des défenseurs) tuent `h` avant de se vider
// et avant qu'il quitte la salle : dégâts réduits par ses TOUGH boostées (toughFactor), moins soin hostile,
// multipliés par le nombre de salves que l'énergie moyenne des tours permet et par les ticks qu'il lui faut
// pour sortir (escape), au moins ses PV.
// Dépasser le soin ne suffit pas : une paire d'Invaders au bord de la salle, à portée 30 des tours, prend 12 PV
// nets par tick et vide les tours avant d'arriver au contact, où elles l'auraient tuée.
function killable(h, hostiles, towers, extra) {
  const net = (salvo(towers, h) + extra) * toughFactor(h) - hostileHeal(h, hostiles);
  const energy = towers.reduce((sum, t) => sum + t.store[RESOURCE_ENERGY], 0);
  const shots = towers.length ? energy / (TOWER_ENERGY_COST * towers.length) : Infinity;
  return net > 0 && net * Math.min(shots, escape(h)) >= h.hits;
}

// Salves que les tours ont avant que `h` sorte de la salle : sa distance à la case de sortie la plus proche, plus le tick
// en cours. Un drainer (18 HEAL) entrait en (1, 27) dans E25S3, prenait ~9 salves et ressortait se soigner, toutes les
// ~18 ticks : ~15 énergie/tick de tours pour rien, presque tout le revenu de la salle (2026-11-26).
// Un Invader ne ressort jamais se soigner : toutes les salves comptent. Sinon, entré au bord de W21S25 le 2026-12-08,
// il tuait les deux mineurs sans que la tour tire (7 salves à 450 < 5 000 PV).
function escape(h) {
  if (h.owner.username === INVADER) return Infinity;
  const exit = h.pos.findClosestByRange(FIND_EXIT);
  return exit ? h.pos.getRangeTo(exit) + 1 : Infinity;
}

// Hostile visé par les tours (et en priorité par les défenseurs), ou null.
// Seuls comptent ceux que tours et défenseurs à portée peuvent tuer (killable) : sinon les tours se vident pour rien.
// Priorité : soigneur, puis claimer (attackController bloque l'amélioration), puis cible tuée par cette salve,
// puis celle qui prend le plus de dégâts (la plus proche des tours).
function target(room) {
  const cached = targetCache[room.name];
  if (cached && cached.time === Game.time) return Game.getObjectById(cached.id);
  const hostiles = threats(room);
  const towers = loadedTowers(room);
  let best = null;
  let bestKey = Infinity;
  for (const h of hostiles) {
    const damage = salvo(towers, h) + defenderDamage(h);
    if (!killable(h, hostiles, towers, defenderDamage(h))) continue;
    const rank = h.getActiveBodyparts(HEAL) ? 0 : h.getActiveBodyparts(CLAIM) ? 1 : h.hits <= damage ? 2 : 3;
    const key = rank * 1e6 - damage;
    if (key < bestKey) {
      bestKey = key;
      best = h;
    }
  }
  targetCache[room.name] = { time: Game.time, id: best && best.id };
  return best;
}

// Cases (x * 50 + y) à l'intérieur de la coupe (plan.cut) : atteintes depuis un spawn sans traverser la coupe,
// cases de la coupe exclues. null sans coupe ou sans spawn : toute la salle compte comme l'intérieur.
function insideCells(room) {
  const cut = room.memory.plan && room.memory.plan.cut;
  const spawn = room.find(FIND_MY_SPAWNS)[0];
  if (!cut || !spawn) return null;
  const id = cut.join();
  const cached = insideCache[room.name];
  if (cached && cached.cut === id) return cached.cells;
  const terrain = room.getTerrain();
  const closed = new Set(cut);
  const start = spawn.pos.x * 50 + spawn.pos.y;
  const cells = new Set([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const x = Math.floor(queue[i] / 50);
    const y = queue[i] % 50;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const k = (x + dx) * 50 + y + dy;
        if (x + dx < 0 || x + dx > 49 || y + dy < 0 || y + dy > 49 || cells.has(k) || closed.has(k)) continue;
        if (terrain.get(x + dx, y + dy) === TERRAIN_MASK_WALL) continue;
        cells.add(k);
        queue.push(k);
      }
    }
  }
  insideCache[room.name] = { cut: id, cells };
  return cells;
}

// Cases intérieures (x * 50 + y) à POST_MARGIN cases au moins de toute case praticable hors des murs. null sans coupe.
function postCells(room) {
  const inside = insideCells(room);
  if (!inside) return null;
  const id = room.memory.plan.cut.join();
  const cached = postCache[room.name];
  if (cached && cached.cut === id) return cached.cells;
  const terrain = room.getTerrain();
  const cut = new Set(room.memory.plan.cut);
  const near = new Set();
  for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
      const k = x * 50 + y;
      if (inside.has(k) || cut.has(k) || terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
      for (let dx = 1 - POST_MARGIN; dx < POST_MARGIN; dx++) {
        for (let dy = 1 - POST_MARGIN; dy < POST_MARGIN; dy++) near.add((x + dx) * 50 + y + dy);
      }
    }
  }
  const cells = [...inside].filter((k) => !near.has(k));
  postCache[room.name] = { cut: id, cells };
  return cells;
}

// Poste des gardiens face à des hostiles hors des murs : la case de postCells la plus proche d'eux, d'où ils
// rejoignent vite une brèche sans offrir de cible aux tireurs du dehors. undefined sans coupe ou sans case sûre.
// Le 2026-11-28, deadlydd campait en x=1 d'E25S3 sans tirer ; postés au spawn, les gardiens étaient à 11 cases de la coupe.
function post(room, hostiles) {
  const cells = postCells(room);
  if (!cells || !cells.length || !hostiles.length) return undefined;
  let best;
  let bestRange = Infinity;
  for (const k of cells) {
    const x = Math.floor(k / 50);
    const y = k % 50;
    // Portée, puis distance de Manhattan pour départager : la case en face d'eux plutôt qu'en biais.
    const range = Math.min(...hostiles.map((h) => {
      const dx = Math.abs(h.pos.x - x);
      const dy = Math.abs(h.pos.y - y);
      return Math.max(dx, dy) + (dx + dy) / 100;
    }));
    if (range < bestRange) {
      best = k;
      bestRange = range;
    }
  }
  return new RoomPosition(Math.floor(best / 50), best % 50, room.name);
}

// Appelle `fn` pour chaque case voisine de `k` (x * 50 + y) dans la salle.
function around(k, fn) {
  const x = Math.floor(k / 50);
  const y = k % 50;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if ((dx || dy) && x + dx >= 0 && x + dx <= 49 && y + dy >= 0 && y + dy <= 49) fn((x + dx) * 50 + y + dy);
    }
  }
}

// Côté de sortie (FIND_EXIT_*) de la case `k` si elle est au bord de la salle, sinon undefined.
function edge(k) {
  const x = Math.floor(k / 50);
  const y = k % 50;
  if (y === 0) return FIND_EXIT_TOP;
  if (x === 49) return FIND_EXIT_RIGHT;
  if (y === 49) return FIND_EXIT_BOTTOM;
  if (x === 0) return FIND_EXIT_LEFT;
  return undefined;
}

// Côtés de sortie que protège chaque case de la coupe (Map clé → Set de FIND_EXIT_*) : ceux qu'atteint, sans traverser
// la coupe, l'extérieur collé à elle. null sans coupe ni intérieur (voir insideCells).
// Sur E25S3, la rangée nord (y 2) ne mène qu'à la sortie haut, la colonne est (x 47) qu'à la sortie droite.
function cutSides(room) {
  const cut = room.memory.plan && room.memory.plan.cut;
  const inside = insideCells(room);
  if (!cut || !inside) return null;
  const id = cut.join();
  const cached = sidesCache[room.name];
  if (cached && cached.cut === id) return cached.sides;
  const terrain = room.getTerrain();
  const closed = new Set(cut);
  const open = (k) => !inside.has(k) && !closed.has(k) && terrain.get(Math.floor(k / 50), k % 50) !== TERRAIN_MASK_WALL;
  // Zone extérieure de chaque case dehors : un même Set des côtés atteints, partagé par toute la zone.
  const zone = new Map();
  const sides = new Map();
  for (const c of cut) {
    const mine = new Set();
    around(c, (n) => {
      if (!open(n)) return;
      if (!zone.has(n)) {
        const reached = new Set();
        const queue = [n];
        zone.set(n, reached);
        for (let i = 0; i < queue.length; i++) {
          const side = edge(queue[i]);
          if (side) reached.add(side);
          around(queue[i], (m) => {
            if (open(m) && !zone.has(m)) {
              zone.set(m, reached);
              queue.push(m);
            }
          });
        }
      }
      for (const side of zone.get(n)) mine.add(side);
    });
    sides.set(c, mine);
  }
  sidesCache[room.name] = { cut: id, sides };
  return sides;
}

// Cases de la coupe à ne plus monter : celles dont tous les côtés protégés (cutSides) sont dans room.memory.quietSides
// (FIND_EXIT_* : 1 haut, 3 droite, 5 bas, 7 gauche), posé à la main. Le 2026-11-27 sur E25S3, nord et est :
// E25S2 et E26S3, réservées par GT500, n'ont jamais envoyé personne ; les raids de deadlydd viennent de l'ouest.
function quiet(room) {
  const calm = room.memory.quietSides;
  const sides = calm && calm.length ? cutSides(room) : null;
  const idle = new Set();
  if (!sides) return idle;
  for (const [k, s] of sides) if ([...s].every((d) => calm.includes(d))) idle.add(k);
  return idle;
}

// Vrai si `pos` est à l'intérieur des murs (voir insideCells).
function inBase(room, pos) {
  const cells = insideCells(room);
  return !cells || cells.has(pos.x * 50 + pos.y);
}

// Vrai si `pos` est dans les murs (inBase) ou au contact d'une case de la coupe (plan.cut) : un hostile y casse la coupe,
// au plus près des tours. Les défenseurs attendent qu'il y soit pour se montrer et tirer (2026-11-29, choix de l'utilisateur).
function atWall(room, pos) {
  if (inBase(room, pos)) return true;
  return room.memory.plan.cut.some((k) => Math.abs(Math.floor(k / 50) - pos.x) <= 1 && Math.abs(k % 50 - pos.y) <= 1);
}

// Vrai si `pos` est hors des murs (ni intérieur ni coupe) alors qu'un hostile dangereux est dans la salle :
// builders et réparations n'y vont pas. Le 2026-11-28, un builder d'E25S3 est sorti réparer une route de la poche ouest
// sous le tir de deadlydd et y est mort.
function unsafe(room, pos) {
  const cells = threats(room).length && insideCells(room);
  if (!cells) return false;
  const k = pos.x * 50 + pos.y;
  return !cells.has(k) && !room.memory.plan.cut.includes(k);
}

// Créeps de joueurs qui attaquent la salle : démanteleurs ou armés (pas les Invaders, que les tours achèvent,
// ni un drainer fait que de HEAL).
function raiders(room) {
  return threats(room).filter((h) => h.owner.username !== INVADER
    && h.body.some((p) => p.type === WORK || p.type === ATTACK || p.type === RANGED_ATTACK));
}

// Vrai si la salle ne peut pas compter sur le mode sans échec : recharge en cours ou plus aucun en réserve,
// ou mode sans échec qui finit dans moins de VIGIL_LEAD ticks. Des gardiens tiennent alors la coupe (rôle warden).
// Le 2026-11-27, le mode sans échec activé contre deadlydd laissait ensuite E25S3 32 h sans recours.
function vigil(room) {
  const c = room.controller;
  if (!c || !c.my || c.level < VIGIL_RCL) return false;
  if (c.safeMode) return c.safeMode < VIGIL_LEAD;
  return !!c.safeModeCooldown || !c.safeModeAvailable;
}

// Vrai si la salle est au pied de guerre : RCL VIGIL_RCL ou plus et recharge du mode sans échec en cours.
// La recharge court 50 000 ticks dès l'activation : elle couvre le mode sans échec lui-même (la coupe monte pendant
// qu'il protège) puis les ~30 000 ticks sans recours qui suivent (repairTarget, spawner.FORTIFY_BUILDERS_WAR).
function exposed(room) {
  const c = room.controller;
  return !!c && !!c.my && c.level >= VIGIL_RCL && !!c.safeModeCooldown;
}

// Hostiles dangereux à l'intérieur des murs (tous sans coupe, voir inBase).
function intruders(room) {
  return threats(room).filter((h) => inBase(room, h.pos));
}

// Cases bloquées (structure obstacle) et remparts à nous de la salle (x * 50 + y), recalculés à chaque tick.
function layout(room) {
  const cached = layoutCache[room.name];
  if (cached && cached.time === Game.time) return cached;
  const blocked = new Set();
  const ramparts = new Set();
  for (const s of room.find(FIND_STRUCTURES)) {
    const k = s.pos.x * 50 + s.pos.y;
    if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) blocked.add(k);
    else if (s.structureType === STRUCTURE_RAMPART && s.my) ramparts.add(k);
  }
  layoutCache[room.name] = { time: Game.time, blocked, ramparts };
  return layoutCache[room.name];
}

// Vrai si une structure bloquante occupe `pos`.
function blocked(room, pos) {
  return layout(room).blocked.has(pos.x * 50 + pos.y);
}

// Postes de tir sur `h` (RoomPosition) : remparts où se tenir et cases intérieures (insideCells) libres de structure
// bloquante, à portée DEFENDER_RANGE. Le tir passe par-dessus les murs : posté juste derrière la coupe, un défenseur
// atteint les démanteleurs qui la cassent. Le 2026-11-29, 4 démanteleurs et 4 soigneurs de deadlydd se massaient face
// à la coupe ouest d'E25S3, qui n'avait qu'un rempart (16,14) : un seul défenseur, jugé sans espoir, et le mode sans
// échec à la brèche pour seule réponse.
function firingSpots(room, h) {
  const inside = insideCells(room);
  const { blocked, ramparts } = layout(room);
  const spots = [];
  for (let x = Math.max(1, h.pos.x - DEFENDER_RANGE); x <= Math.min(48, h.pos.x + DEFENDER_RANGE); x++) {
    for (let y = Math.max(1, h.pos.y - DEFENDER_RANGE); y <= Math.min(48, h.pos.y + DEFENDER_RANGE); y++) {
      const k = x * 50 + y;
      if (!blocked.has(k) && (ramparts.has(k) || (inside && inside.has(k)))) spots.push(new RoomPosition(x, y, room.name));
    }
  }
  return spots;
}

// Vrai si un défenseur peut tirer sur `h` sans sortir des murs : hostile à l'intérieur, ou poste de tir à portée.
function engageable(room, h) {
  return inBase(room, h.pos) || firingSpots(room, h).length > 0;
}

// Vrai si un hostile est dans les murs, ou si un démanteleur (WORK actif) est collé à la coupe (atWall).
// Le 2026-11-30, 7 créeps de deadlydd (1 démanteleur, 2 tireurs, 4 soigneurs) allaient et venaient entre la sortie ouest
// d'E25S3 et la coupe toutes les ~100 ticks sans démanteler : 4 défenseurs en continu (~13 énergie/tick) ne tuaient rien
// et gardaient le stockage sous la réserve, amélioration en pause.
// Vrai aussi si un hostile offre un poste de tir à l'abri (safeSpots) : les défenseurs le harcèlent sans risque.
function striking(room, hostiles) {
  return hostiles.some((h) => inBase(room, h.pos) || (h.getActiveBodyparts(WORK) > 0 && atWall(room, h.pos))
    || safeSpots(room, h, hostiles).length > 0);
}

// Postes de tir sur `h` (firingSpots) à l'abri : rempart, ou case hors de portée de tout RANGED_ATTACK hostile.
// Le 2026-11-30, les tireurs de deadlydd cassaient le mur (16, 11) d'E25S3 depuis x = 13, à portée 3, démanteleur et
// soigneurs en x = 14 : depuis x = 17, les défenseurs touchent ces derniers sans être à portée des tireurs.
function safeSpots(room, h, hostiles) {
  const { ramparts } = layout(room);
  const shooters = hostiles.filter((o) => o.getActiveBodyparts(RANGED_ATTACK) > 0);
  return firingSpots(room, h).filter((p) => ramparts.has(p.x * 50 + p.y)
    || !shooters.some((o) => o.pos.inRangeTo(p, DEFENDER_RANGE)));
}

// Défenseurs voulus : aucun si les tours peuvent tuer chaque hostile (killable), sinon assez de RANGED_ATTACK
// pour égaler les parties ATTACK, RANGED_ATTACK et HEAL des hostiles que les défenseurs peuvent atteindre sans sortir
// des murs (engageable ; au moins 1, au plus MAX_DEFENDERS). Hostiles tous hors de portée d'un poste de tir : aucun.
// Ils cassent les murs à portée des tours, qui les achèvent en approchant ; envoyés au-devant d'eux, hors de portée
// utile des tours, les défenseurs mouraient un à un (3 morts pour une mise à mort le 9 novembre).
// Hostiles tous dehors : au plus un défenseur par poste de tir (firingSpots).
// Aucun non plus tant que personne ne frappe la coupe ni n'est dans les murs (striking) : tireurs et soigneurs qui
// viennent au contact puis repartent ne coûtent que les tirs des tours (2026-11-30, choix de l'utilisateur). Risque
// accepté : un défenseur met ~150 ticks à naître une fois le démanteleur à la coupe, le mode sans échec reste le recours.
// Aucun en mode sans échec : les hostiles ne peuvent rien contre la salle.
// Aucun non plus si tous ces défenseurs et les tours ne dépassent le soin d'aucun hostile : ils vident la salle
// de son énergie sans rien tuer. Les tours attendent que les hostiles approchent, le mode sans échec reste le dernier
// recours.
function defenders(room) {
  if (room.controller.safeMode) return 0;
  const hostiles = threats(room);
  if (!striking(room, hostiles)) return 0;
  const towers = loadedTowers(room);
  if (towers.length && hostiles.every((h) => killable(h, hostiles, towers, 0))) return 0;
  // Seuls comptent les hostiles à portée d'un poste de tir, même pour un raid de démanteleurs encore loin : anticiper
  // coûte ~5 000 d'énergie par défenseur s'ils repartent sans attaquer (2026-11-29, choix de l'utilisateur). Risque
  // accepté : un mur de 1 M tombe en ~170 ticks sous 5 démanteleurs à 25 WORK, un défenseur met 150 ticks à naître.
  const reachable = hostiles.filter((h) => engageable(room, h));
  if (!reachable.length) return 0;
  const parts = reachable.reduce((sum, h) => sum + h.getActiveBodyparts(ATTACK)
    + h.getActiveBodyparts(RANGED_ATTACK) + h.getActiveBodyparts(HEAL), 0);
  // RANGED_ATTACK d'un défenseur à la capacité de la salle (corps [RANGED_ATTACK, MOVE] répété, voir spawner).
  const unit = BODYPART_COST[RANGED_ATTACK] + BODYPART_COST[MOVE];
  const perDefender = Math.max(1, Math.min(Math.floor(room.energyCapacityAvailable / unit), MAX_CREEP_SIZE / 2));
  // Hostiles tous dehors : pas plus de défenseurs que de postes de tir (firingSpots).
  const spots = reachable.some((h) => inBase(room, h.pos)) ? MAX_DEFENDERS
    : new Set(reachable.flatMap((h) => firingSpots(room, h).map((p) => p.x * 50 + p.y))).size;
  const count = Math.min(MAX_DEFENDERS, spots, Math.max(1, Math.ceil(parts / perDefender)));
  // Espoir jugé sur tous les défenseurs voulus : postés derrière les murs, ils tiennent le temps d'arriver tous.
  const hopeless = reachable.every((h) => salvo(towers, h) + count * perDefender * RANGED_ATTACK_POWER
    <= hostileHeal(h, hostiles));
  return hopeless ? 0 : count;
}

// Rempart le plus bas posé sur une structure vitale (VITAL) ou sur la coupe (plan.cut) sous VITAL_RAMPART_FLOOR,
// ou undefined.
function weakRampart(room) {
  const mine = room.find(FIND_MY_STRUCTURES);
  const key = (s) => s.pos.x * 50 + s.pos.y;
  const vital = new Set(mine.filter((s) => VITAL.includes(s.structureType)).map(key));
  for (const k of (room.memory.plan && room.memory.plan.cut) || []) vital.add(k);
  return mine.filter((s) => s.structureType === STRUCTURE_RAMPART && s.hits < VITAL_RAMPART_FLOOR && vital.has(key(s)))
    .sort((a, b) => a.hits - b.hits)[0];
}

// Tours : tirent sur la cible commune, sinon soignent (seulement sans hostile dangereux : soigner un défenseur
// face à un ennemi que les tours ne peuvent pas tuer les vide pour rien, elles gardent leur énergie pour tirer),
// sinon réparent tant qu'elles gardent la moitié de leur énergie : d'abord le rempart d'une structure vitale
// ou de la coupe sous VITAL_RAMPART_FLOOR, à toute portée, puis la structure de damagedStructure.
// Une seule tour répare, la plus proche : une réparation coûte le même prix à toute portée et rend 4 fois moins de loin.
// Murs et remparts seulement à TOWER_OPTIMAL_RANGE, ou rempart mourant : plus loin, un builder rend 5 fois plus
// par énergie (100 PV contre 20 à portée 20) ; les tours gardent la leur pour tirer.
function runTowers(room) {
  const towers = room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER });
  if (!towers.length) return;
  const enemy = target(room);
  const wounded = room.find(FIND_MY_CREEPS, { filter: (c) => c.hits < c.hitsMax });
  if (enemy) {
    for (const tower of towers) tower.attack(enemy);
    return;
  }
  if (wounded.length && !threats(room).length) {
    for (const tower of towers) tower.heal(tower.pos.findClosestByRange(wounded));
    return;
  }
  const ready = towers.filter((t) => t.store[RESOURCE_ENERGY] > t.store.getCapacity(RESOURCE_ENERGY) / 2);
  if (!ready.length) return;
  const weak = weakRampart(room);
  if (weak) {
    weak.pos.findClosestByRange(ready).repair(weak);
    return;
  }
  const damaged = damagedStructure(room);
  const tower = damaged && damaged.pos.findClosestByRange(ready);
  if (!tower) return;
  const barrier = damaged.structureType === STRUCTURE_WALL || damaged.structureType === STRUCTURE_RAMPART;
  if (!barrier || damaged.hits <= RAMPART_DYING || tower.pos.inRangeTo(damaged, TOWER_OPTIMAL_RANGE)) tower.repair(damaged);
}

// Vrai si un hostile joueur est à l'intérieur de la coupe (`cells`, voir insideCells), ou dans la salle si elle n'a pas
// de coupe (null : sans spawn, ou avant tour et stockage) : rien ne l'y arrêterait, une tour seule non plus
// (7 500 PV/tick de démanteleurs). Invaders exclus : les tours les achèvent, la règle des structures vitales reste pour eux.
function breached(cells, hostiles) {
  return hostiles.some((h) => h.owner.username !== INVADER && (!cells || cells.has(h.pos.x * 50 + h.pos.y)));
}

// Vrai si tours et défenseurs tuent `h` en SAFE_MODE_GRACE ticks au plus (et avant que les tours se vident, killable).
function quickKill(h, hostiles, towers) {
  const extra = defenderDamage(h);
  const net = (salvo(towers, h) + extra) * toughFactor(h) - hostileHeal(h, hostiles);
  return net * SAFE_MODE_GRACE >= h.hits && killable(h, hostiles, towers, extra);
}

// Mode sans échec en dernier recours : un spawn, une tour, le stockage ou le terminal est tombé sous la moitié
// de ses points de vie (le rempart qui le couvrait est tombé),
// ou un claimer hostile approche du contrôleur. Activé avant son premier attackController : un contrôleur
// `upgradeBlocked` peut refuser le mode sans échec (la doc le confirme pour les nukes) ; l'appel est tenté quand même.
// Salle sans coupe (breached) : activé dès qu'un joueur armé y entre, rien d'autre ne l'arrêterait (pioneers et
// carriers meurent avant la première structure vitale, une tour seule tombe face aux démanteleurs).
// Coupe percée (breached) : un joueur armé ou démanteleur à l'intérieur des murs. La moitié des PV ne suffit pas :
// 6 démanteleurs à 25 WORK (7 500 PV/tick, E24S3 le 2026-11-26) abattent spawn, tour ou terminal en un tick une fois
// leur rempart tombé, sans jamais passer sous la moitié.
// Un seul mode sans échec à la fois sur le compte : pendant ce temps, les autres salles n'ont plus le leur.
// Gardé tant que la salle n'est pas vraiment en danger (2026-11-29) : coupe percée et structure vitale entamée ne comptent
// que si un hostile survit plus de SAFE_MODE_GRACE ticks aux tours et défenseurs (quickKill). Un claimer le déclenche
// toujours : son attackController peut rendre le mode sans échec indisponible.
function lastResort(room, hostiles) {
  const c = room.controller;
  if (c.safeMode || c.safeModeCooldown || !c.safeModeAvailable) return;
  const claimer = hostiles.some((h) => h.getActiveBodyparts(CLAIM) && h.pos.inRangeTo(c, CLAIMER_ALERT_RANGE));
  const towers = loadedTowers(room);
  const deadly = hostiles.filter((h) => !quickKill(h, hostiles, towers));
  if (!claimer && !deadly.length) return;
  if (claimer || breached(insideCells(room), deadly) || room.find(FIND_MY_STRUCTURES, {
    filter: (s) => VITAL.includes(s.structureType) && s.hits < s.hitsMax / 2,
  }).length) c.activateSafeMode();
}

module.exports.run = function () {
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (!room.controller || !room.controller.my) continue;
    // Une salle en erreur ne doit pas couper les tours ni le mode sans échec des autres.
    attempt(`defense ${name}`, () => {
      runTowers(room);
      const hostiles = threats(room);
      if (hostiles.length) lastResort(room, hostiles);
      // Raid de joueur vu : la coupe reste visée à WALL_HITS_WAR (repairTarget).
      if (hostiles.length && !room.memory.besieged && raiders(room).length) room.memory.besieged = Game.time;
    });
  }
};

module.exports.threats = threats;
module.exports.intruders = intruders;
module.exports.raiders = raiders;
module.exports.vigil = vigil;
module.exports.exposed = exposed;
module.exports.cutSides = cutSides;
module.exports.quiet = quiet;
module.exports.toughFactor = toughFactor;
module.exports.dangerous = dangerous;
module.exports.killable = killable;
module.exports.breached = breached;
module.exports.FRIENDS = FRIENDS;
module.exports.INVADER = INVADER;
module.exports.target = target;
module.exports.towerDamage = towerDamage;
module.exports.defenders = defenders;
module.exports.striking = striking;
module.exports.damagedStructure = damagedStructure;
module.exports.repairTarget = repairTarget;
module.exports.secure = secure;
module.exports.inBase = inBase;
module.exports.atWall = atWall;
module.exports.insideCells = insideCells;
module.exports.post = post;
module.exports.unsafe = unsafe;
module.exports.VITAL_RAMPART_FLOOR = VITAL_RAMPART_FLOOR;
module.exports.firingSpots = firingSpots;
module.exports.safeSpots = safeSpots;
module.exports.blocked = blocked;
