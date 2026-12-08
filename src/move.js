const intel = require('./intel');

// Ticks consécutifs sans bouger (hors fatigue) avant de recalculer le chemin en contournant les créeps.
const STUCK_TICKS = 2;
// Pareil pour un créep des rôles routiers posé sur une route : la voie est unique et le marais coûte jusqu'à 10 ticks
// par case à un créep chargé. Il attend son tour dans la file ; ce délai ne sert qu'à sortir d'un vrai blocage.
const ROAD_STUCK_TICKS = 25;
// Ticks pendant lesquels un chemin calculé est réutilisé (5 par défaut dans `moveTo`) : moins de pathfinding.
const REUSE_PATH = 20;
// Ticks pendant lesquels le chemin de contournement est suivi : au-delà, on revient au chemin normal (routes).
// Sans cette limite, le détour resterait en cache REUSE_PATH ticks, même une fois le passage libéré.
const DETOUR_TICKS = 3;
// Rôles collés aux routes : plaine à 10 et marais à 50 (route à 1), ils ne quittent la route que s'ils y sont obligés
// (case visée hors route, route coupée). Recherche plus large : l'écart route/plaine élargit l'exploration.
const ROAD_ROLES = new Set(['miner', 'hauler', 'remoteMiner', 'remoteHauler']);
const ROAD_COSTS = { plainCost: 10, swampCost: 50, maxOps: 6000 };
// Transporteur à vide (que des MOVE et des CARRY vides) : aucune fatigue, une case par tick sur tout terrain.
// Il coupe au plus court et laisse la route aux créeps chargés. Sauf `remoteHauler`, tenu à la route même à vide
// (E58S44 le 2026-12-02 : il quittait la route en 35,12 pour couper vers sa source).
const FREE_COSTS = { plainCost: 1, swampCost: 1 };
const unladen = (creep) => creep.memory.role !== 'remoteHauler' && !creep.store.getUsedCapacity()
  && creep.body.every((p) => p.type === MOVE || p.type === CARRY);
// Coûts du tracé des routes (planner, remoteMining) : une fois la route posée, chaque case coûte 1 tick quel que soit
// le terrain, donc le chemin le plus court en cases est le plus rapide. Écarts faibles : route existante (ROAD) puis
// plaine puis marais ne départagent que des chemins de longueur voisine (un détour d'une case pour réutiliser
// une route ne vaut que s'il évite 4 cases neuves).
const PLAN_COSTS = { road: 4, plainCost: 5, swampCost: 6 };

// Dernière position connue de chaque créep, par nom, gardée hors de `Memory` : écrite à chaque déplacement,
// elle alourdirait la sérialisation. Perdue au reset du global, ce qui remet juste le compteur à zéro.
const lastSeen = {};
// Dernière destination demandée par chaque créep : sa zone de travail. Un créep poussé ne s'en éloigne jamais.
const goals = {};
// Fin du détour en cours de chaque créep (Game.time), par nom.
const detours = {};
// Intentions de déplacement du tick (nom → { creep, dir }), exécutées ensemble par `run`.
let intents = {};
let intentTick = -1;

function intend(creep, dir) {
  if (intentTick !== Game.time) {
    intents = {};
    intentTick = Game.time;
  }
  intents[creep.name] = { creep, dir };
}

const onRoad = (room, x, y) => room.lookForAt(LOOK_STRUCTURES, x, y).some((s) => s.structureType === STRUCTURE_ROAD);

// Vrai si le créep doit rester sur la route où il se trouve. Sans route sous lui (salle pas encore équipée), il circule librement.
// À vide, un transporteur n'y est pas tenu (voir FREE_COSTS).
const roadBound = (creep) => ROAD_ROLES.has(creep.memory.role) && !unladen(creep) && onRoad(creep.room, creep.pos.x, creep.pos.y);

// Rend infranchissables les cases du bord (sorties) dans la matrice de coûts.
function blockExits(costs) {
  for (let i = 0; i < 50; i++) {
    costs.set(i, 0, 255);
    costs.set(i, 49, 255);
    costs.set(0, i, 255);
    costs.set(49, i, 255);
  }
  return costs;
}

// Rend infranchissables les cases de nos créeps arrivés sur leur case de travail (mineur sur son conteneur,
// upgrader sur sa place) : `push` ne les déplace jamais. Sinon le chemin des routiers passe par le conteneur
// du mineur (route posée dessus) et le transporteur chargé attend ROAD_STUCK_TICKS derrière lui à chaque trajet
// (E57S44 le 2026-12-02 : hauler planté en 11,12 derrière le mineur en 11,11, spawn à sec).
function blockParked(self, roomName, costs) {
  if (!costs) return costs;
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    const g = goals[name];
    if (c !== self && g && c.pos.roomName === roomName && g.roomName === roomName && c.pos.x === g.x && c.pos.y === g.y) {
      costs.set(c.pos.x, c.pos.y, 255);
    }
  }
  return costs;
}

// Remplace `creep.moveTo` : même signature et même code de retour.
// Le chemin est calculé par `moveTo`, mais le pas est seulement noté : `run` l'exécute en fin de tick,
// en poussant les créeps immobiles qui barrent la route.
// Le chemin ignore les autres créeps (`ignoreCreeps`, faux par défaut dans `moveTo`) : `run` les pousse. Un créep bloqué
// malgré tout (créep qui ne peut pas céder sa case) piétine : on détecte ce blocage et on force un nouveau chemin
// qui les contourne.
function to(creep, target, opts = {}) {
  // Plaine à 2 et marais à 10 (1 et 5 par défaut) : la route (1) devient moins chère que la plaine, les créeps la suivent.
  opts = Object.assign({ reusePath: REUSE_PATH, plainCost: 2, swampCost: 10, ignoreCreeps: true },
    unladen(creep) ? FREE_COSTS : ROAD_ROLES.has(creep.memory.role) ? ROAD_COSTS : null, opts);
  const here = `${creep.pos.roomName}:${creep.pos.x}:${creep.pos.y}`;
  const last = lastSeen[creep.name];
  // Ne compte que les appels de ticks consécutifs : un créep qui travaille sur place n'est pas bloqué.
  const stuck = last && last.pos === here && last.time === Game.time - 1 && creep.fatigue === 0
    ? last.n + 1 : 0;
  lastSeen[creep.name] = { pos: here, time: Game.time, n: stuck };
  if (stuck >= STUCK_TICKS && (stuck >= ROAD_STUCK_TICKS || !roadBound(creep))) {
    // Oublie le chemin en cache, qui traverse le créep gênant.
    delete creep.memory._move;
    opts = Object.assign({}, opts, { ignoreCreeps: false });
    detours[creep.name] = Game.time + DETOUR_TICKS;
  } else if (detours[creep.name] <= Game.time) {
    // Détour fini : on oublie le chemin de contournement pour recalculer le chemin normal.
    delete creep.memory._move;
    delete detours[creep.name];
  }
  const pos = target.pos || target;
  // Cible dans la salle : cases de sortie interdites. Un pas dessus fait changer de salle (ex. : longer une ligne
  // de murs collée au bord), où le créep peut se faire tuer.
  if (pos.roomName === creep.pos.roomName) {
    opts = Object.assign({ maxRooms: 1, costCallback: (roomName, costs) => blockParked(creep, roomName, blockExits(costs)) }, opts);
  } else {
    opts = Object.assign({ costCallback: (roomName, costs) => blockParked(creep, roomName, costs) }, opts);
  }
  goals[creep.name] = { x: pos.x, y: pos.y, roomName: pos.roomName };
  // `moveTo` (et `moveByPath` qu'il appelle) finit toujours par `this.move(direction)` : on intercepte ce pas.
  creep.move = (dir) => {
    intend(creep, dir);
    return OK;
  };
  try {
    return creep.moveTo(target, opts);
  } finally {
    delete creep.move;
  }
}

// Prochaine salle du trajet de chaque créep ({ from, to, next }), par nom : findRoute seulement à chaque changement de salle.
const hops = {};

// Rejoint la salle `roomName` salle par salle, par le trajet sûr d'intel.route (ni keepers, ni salles hostiles).
// Faux si aucun trajet sûr : le créep reste sur place plutôt que de se faire tuer, et cherche à nouveau tous les
// ROUTE_RETRY ticks (gardée telle quelle, l'absence de trajet le bloquait jusqu'au reset du global).
const ROUTE_RETRY = 10;
function travel(creep, roomName) {
  let hop = hops[creep.name];
  if (!hop || hop.from !== creep.room.name || hop.to !== roomName || (!hop.next && Game.time % ROUTE_RETRY === 0)) {
    // Intel de la salle traversée mise à jour (propriétaire, hostiles) avant le trajet : sans ça, une intel périmée
    // envoyait tous les créeps au même piège. Le 2026-12-07, 41 claimers sont morts un par un dans W22S25, prise par
    // Raithe depuis le dernier passage de l'éclaireur (~26 000 d'énergie).
    intel.watch(creep.room);
    const r = intel.route(creep.room.name, roomName);
    hop = hops[creep.name] = { from: creep.room.name, to: roomName, next: r && r.length ? r[0].room : null };
  }
  if (!hop.next) return false;
  // maxRooms 2 : le chemin entre directement dans la salle suivante, sans détour par une autre.
  to(creep, new RoomPosition(25, 25, hop.next), { range: 22, maxRooms: 2 });
  return true;
}

// Accessibilité de chaque objet au sol (tas, tombe, ruine), par id, gardée jusqu'au reset du global : le chemin
// n'est calculé qu'une fois par objet. Ces objets vivent peu, le cache n'a pas à suivre les murs qui changent.
const reach = {};

// Vrai si un chemin mène à côté de la cible dans la salle. Une cible enfermée (poche derrière les murs de la zone
// de respawn, où un envahisseur est mort) retiendrait sinon le créep contre le mur tant qu'elle existe.
function reachable(creep, target) {
  if (reach[target.id] === undefined) {
    const path = creep.pos.findPathTo(target.pos, { ignoreCreeps: true, range: 1, maxRooms: 1, maxOps: ROAD_COSTS.maxOps,
      costCallback: (roomName, costs) => blockExits(costs) });
    const end = path.length ? path[path.length - 1] : creep.pos;
    reach[target.id] = target.pos.inRangeTo(end.x, end.y, 1);
  }
  return reach[target.id];
}

// Pas d'une case dans une direction, à la place de `creep.move`.
function step(creep, dir) {
  intend(creep, dir);
  return OK;
}

const key = (roomName, x, y) => `${roomName}:${x}:${y}`;
const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

// Case voisine dans la direction `dir`, hors de la salle si elle sort de la grille.
function offset(pos, dir) {
  return { x: pos.x + DX[dir], y: pos.y + DY[dir], roomName: pos.roomName };
}

// Case où un créep poussé peut aller : hors bord (une sortie le changerait de salle), praticable, sans créep.
function free(room, p, at, dests) {
  if (p.x < 1 || p.x > 48 || p.y < 1 || p.y > 48) return false;
  const k = key(p.roomName, p.x, p.y);
  if (at[k] || dests.has(k)) return false;
  if (room.getTerrain().get(p.x, p.y) === TERRAIN_MASK_WALL) return false;
  return !room.lookForAt(LOOK_STRUCTURES, p.x, p.y).some((s) => OBSTACLE_OBJECT_TYPES.includes(s.structureType)
    || (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic));
}

// Pousse un créep immobile hors de la case `from` voulue par un autre : d'abord en échangeant leurs places,
// sinon vers une case libre voisine, sans jamais s'éloigner de sa zone de travail (`goals`).
// Un créep des rôles routiers posé sur une route n'en est pas poussé : seul un échange peut le déplacer.
// Un créep fixe (mineur sur son conteneur) ne bouge donc pas. Vrai si un pas a été donné.
function push(creep, swap, at, dests) {
  if (creep.fatigue > 0 || !creep.getActiveBodyparts(MOVE)) return false;
  const goal = goals[creep.name];
  const zoned = goal && goal.roomName === creep.pos.roomName;
  const limit = zoned ? creep.pos.getRangeTo(goal.x, goal.y) : Infinity;
  const near = (p) => !zoned || Math.max(Math.abs(p.x - goal.x), Math.abs(p.y - goal.y)) <= limit;
  const swapDir = creep.pos.getDirectionTo(swap.x, swap.y);
  if (swap.x >= 1 && swap.x <= 48 && swap.y >= 1 && swap.y <= 48 && near(swap)) {
    creep.move(swapDir);
    return true;
  }
  const keepRoad = roadBound(creep);
  for (let dir = 1; dir <= 8; dir++) {
    const p = offset(creep.pos, dir);
    if (near(p) && free(creep.room, p, at, dests) && (!keepRoad || onRoad(creep.room, p.x, p.y))) {
      creep.move(dir);
      dests.add(key(p.roomName, p.x, p.y));
      return true;
    }
  }
  return false;
}

// Exécute les pas du tick. Un créep qui avance sur la case d'un de nos créeps immobile le pousse
// (échange ou pas de côté) : le moteur accepte les échanges et les files de créeps qui avancent ensemble.
// À appeler une fois par tick, après les rôles.
function run() {
  if (intentTick !== Game.time) return;
  const at = {};
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    if (!c.spawning) at[key(c.pos.roomName, c.pos.x, c.pos.y)] = c;
  }
  const movers = Object.values(intents);
  const dests = new Set(movers.map(({ creep, dir }) => {
    const p = offset(creep.pos, dir);
    return key(p.roomName, p.x, p.y);
  }));
  for (const { creep, dir } of movers) {
    creep.move(dir);
    const p = offset(creep.pos, dir);
    const other = at[key(p.roomName, p.x, p.y)];
    // Poussé une seule fois : il a désormais son propre pas.
    if (other && !intents[other.name] && push(other, creep.pos, at, dests)) intents[other.name] = { creep: other };
  }
  intents = {};
}

// Oublie un créep mort.
function forget(name) {
  delete lastSeen[name];
  delete goals[name];
  delete detours[name];
  delete hops[name];
}

// Groupe de combat (tueurs de keepers, gardes) : chacun à cette portée au plus du meneur avant d'approcher.
const GROUP_RANGE = 2;
// Plus aucun ennemi à cette portée du meneur : le groupe se reforme (sinon le combat est engagé, chacun pour soi).
const CONTACT_RANGE = 5;

const onExit = (c) => c.pos.x === 0 || c.pos.x === 49 || c.pos.y === 0 || c.pos.y === 49;

// Vrai si un créep du groupe `mates` (triés par nom) doit attendre ou rejoindre les autres avant d'avancer. Le meneur
// (nom le plus petit) attend tant qu'un autre est à plus de GROUP_RANGE ; les autres le rejoignent. Pas en plein combat
// (ennemi à CONTACT_RANGE du meneur) : le recul de chacun à portée 3 les écarte un peu, ils restent sur la même cible.
function regroup(creep, mates) {
  const leader = mates[0];
  if (leader.room.find(FIND_HOSTILE_CREEPS, { filter: (c) => leader.pos.inRangeTo(c, CONTACT_RANGE) }).length) return false;
  const apart = mates.some((c) => c.room.name !== leader.room.name || !c.pos.inRangeTo(leader, GROUP_RANGE));
  if (!apart) return false;
  if (creep !== leader) to(creep, leader, { range: 1 });
  // Meneur arrêté sur une case de sortie : le moteur le fait changer de salle à chaque tick et les autres ne le
  // rejoignent jamais (le 2026-11-22, plus de 2 h de va-et-vient entre E25S3 et E25S4). Il attend 3 cases à l'intérieur.
  else if (onExit(creep)) to(creep, new RoomPosition(25, 25, creep.room.name), { range: 22 });
  return true;
}

module.exports = { to, step, travel, reachable, run, forget, regroup, PLAN_COSTS };
