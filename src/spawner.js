const sources = require('./sources');
const defense = require('./defense');
const intel = require('./intel');
const expansion = require('./expansion');
const upgraders = require('./roles/upgrader');
const mineralMiner = require('./roles/mineralMiner');
const mineralHauler = require('./roles/mineralHauler');
const carrier = require('./roles/carrier');
const scout = require('./roles/scout');
const remoteMining = require('./remoteMining');
const boost = require('./boost');
const { attempt } = require('./errors');

const MAX_MINER_WORK = 5;
// Avance du remplacement d'un mineur : le spawn le plus long (50 parties), le temps qu'un spawn occupé se libère.
const MINER_SPAWN_WAIT = 150; // MAX_CREEP_SIZE × CREEP_SPAWN_TIME
// Plus petit upgrader créé : au-dessous, il occupe un poste et du temps de spawn pour presque rien.
const MIN_UPGRADER_WORK = 4;
// Sans tour, un builder est créé dès qu'une structure passe sous cette part de ses points de vie (comme l'urgence du builder).
const REPAIR_RATIO = 0.5;
// Avec un stockage, 1 énergie/tick de revenu en plus par tranche stockée au-dessus du seuil de reprise des upgraders
// (upgraders.storageHigh) : le stock se dépense en upgraders, sans ramener la salle à la pause du stockage bas.
// ponytail: à revoir au RCL 8 (15 énergie/tick d'amélioration au plus).
const STORED_PER_ENERGY = 10000;
// Salle enfermée (`Memory.enclosed`, voir expansion) : sans expansion possible, le stock part deux fois plus vite
// dans l'amélioration (GCL et RCL).
const ENCLOSED_STORED_PER_ENERGY = STORED_PER_ENERGY / 2;
// Énergie/tick consommée par WORK, entretien du corps compris (coût / durée de vie) :
// upgrader 1 (UPGRADE_CONTROLLER_POWER) et un demi-MOVE par WORK ; builder ~4 sur BUILD_POWER 5, une fois retirés
// les temps morts (EFFECTIVE_BUILD_POWER de harabibot), corps polyvalent WORK/CARRY/MOVE.
const UPGRADE_SPEND = UPGRADE_CONTROLLER_POWER + (BODYPART_COST[WORK] + BODYPART_COST[MOVE] / 2) / CREEP_LIFE_TIME;
const BUILD_SPEND = 4 + (BODYPART_COST[WORK] + BODYPART_COST[CARRY] + BODYPART_COST[MOVE]) / CREEP_LIFE_TIME;
// Builder hors chantier (murs, remparts, réparations) : 1 énergie par WORK et par tick de réparation, mais il marche
// d'un mur à l'autre et se recharge la plupart du temps.
// ponytail: 0,4 mesuré le 2026-11-10 sur E25S3 (5 énergie/tick pour 12 WORK) ; à recaler si le stockage dérive.
const REPAIR_SPEND = 0.4 + (BODYPART_COST[WORK] + BODYPART_COST[CARRY] + BODYPART_COST[MOVE]) / CREEP_LIFE_TIME;
// Builder créé sans chantier (entretien des murs et remparts de la coupe) : motifs WORK/CARRY/MOVE au plus.
// Le decay des remparts lointains ne demande que ~0,1 énergie/tick : un corps de 2 300 (12 WORK) était recréé
// à chaque vie pour ça, ~35 k d'énergie par jour sur E25S3 (relevé du 2026-11-13).
// Dès le RCL 7, 8 motifs (~3,2 énergie/tick, ~320 PV/tick) : les murs y montent à 500 000 (defense.WALL_HITS_LATE),
// ~16 M de PV à rattraper sur E25S3, ~2 jours à ce rythme, 5 avec 3 motifs.
// ponytail: plafond fixe ; le tailler sur le déficit des murs si la reprise après une attaque reste trop lente.
const REPAIR_BUILDER_UNITS = 3;
const REPAIR_BUILDER_UNITS_LATE = 8;
const REPAIR_BUILDER_LATE_RCL = 7;
// Dès REPAIR_BUILDER_LATE_RCL, builders d'entretien tant qu'un mur ou rempart de la coupe est sous sa cible et que
// le stockage dépasse FORTIFY_FLOOR : la coupe passe avant la réserve de l'amélioration (100 000).
// Le 2026-11-27, deux démanteleurs boostés de deadlydd (7 200 PV/tick) ont percé en 30 ticks un mur de 150 000 :
// la coupe d'E25S3 était à ~180 000 au lieu de 500 000, il manquait ~9 M de PV (~90 000 d'énergie).
// ponytail: effectif fixe ; le tailler sur le déficit si 3 builders vident trop vite le stockage.
const FORTIFY_BUILDERS = 3;
// Au pied de guerre (defense.exposed : coupe visée à 2 M, ~50 M de PV à monter sur E25S3), 5 builders.
const FORTIFY_BUILDERS_WAR = 5;
const FORTIFY_FLOOR = 30000;
// Gardiens (rôle warden) pendant toute la vigilance (defense.vigil) : 2, raid ou non. À 3 360 d'énergie le gardien, 4
// vidaient le stockage d'E25S3 (17 000 le 2026-11-28, contre 105 000 la veille), et deadlydd campait au bord de la salle
// sans tirer pour les faire sortir en série. Deux boostés UH tuent encore un démanteleur T3 (voir test/defense).
// ponytail: effectif fixe ; remonter à 4 sur raid si une coupe à 650 000 cède avant qu'ils l'aient tué.
const WARDENS = 2;
// Stockage bas (room.memory.storageLow) : au moins 2 haulers, pour qu'un hauler mort ne laisse pas spawn et
// extensions vides (E25S3, 2026-11-28 : un seul hauler, extensions à 13 %).
const STORAGE_LOW_HAULERS = 2;
// Hauler du spawn (sources.local) : part de la capacité de la salle portée par trajet (750 d'énergie, 500 portés au RCL 5).
const LOCAL_HAULER_SHARE = 0.25;
// Soutien d'une salle voisine jeune (expansion.supported). Carrier : 1 250 d'énergie pour ~200 ticks d'aller-retour,
// ~6 énergie/tick chacun. Pioneers : 16 WORK chacun, de quoi dépenser ces ~37 énergie/tick et les 20 de ses sources.
// Garde : corps de tueur (remoteMining.KILLER_BODY) si la salle le paie, sinon 12 RANGED_ATTACK (120 PV/tick), de quoi
// abattre un claimer en quelques ticks tant que la salle n'a pas de tour. Au plus MAX_GUARDS ensemble (voir guards).
const CARRIERS = 6;
const PIONEERS = 3;
const GUARD_UNITS = 12;
const MAX_GUARDS = 3;
// Rôles dont l'entretien est déduit du revenu : ceux qui récoltent et transportent.
const ECONOMY_ROLES = ['miner', 'hauler', 'filler', 'remoteMiner', 'remoteHauler', 'reserver', 'keeperKiller', 'mineralMiner', 'mineralHauler'];
// Renseignements sur une salle voisine jugés périmés après ce nombre de ticks : un éclaireur va les rafraîchir.
const SCOUT_REFRESH = 5000;
// Part du revenu aux builders pendant les chantiers sous upgraders.BUILD_PAUSE_RCL, le reste aux upgraders.
// ponytail: partage fixe ; le régler sur l'avancée des chantiers si construction ou amélioration traîne.
const BUILD_SHARE_EARLY = 0.5;

// Vrai si la salle améliore pendant ses chantiers (sous upgraders.BUILD_PAUSE_RCL).
function earlyBuild(room) {
  return room.controller.level < upgraders.BUILD_PAUSE_RCL;
}

// Part du conteneur du dépôt au-delà de laquelle il est jugé plein.
const DEPOT_FULL = 0.9;

// Vrai si le conteneur du dépôt des upgraders (avant le stockage) est presque plein : la livraison dépasse leur
// consommation, les haulers n'ont plus où livrer. Un upgrader de plus (dans la limite des postes), aucun hauler de renfort.
// Le 2026-12-02 sur E57S44 : dépôt à 1 992 / 2 000, 9 haulers sur 10 pleins sans cible, 3 880 au sol à la source sud,
// 2 upgraders de 4 WORK seulement (moitié du revenu, partage des chantiers, builder presque sans travail).
function depotFull(room) {
  const d = sources.depot(room);
  return !!d && !!d.container && d.container !== room.storage
    && d.container.store[RESOURCE_ENERGY] >= d.container.store.getCapacity(RESOURCE_ENERGY) * DEPOT_FULL;
}
// Garde-fou de rétrogradation : priorité à l'amélioration sous DOWNGRADE_LOW de CONTROLLER_DOWNGRADE,
// levée au-dessus de DOWNGRADE_HIGH (hystérésis : chaque amélioration ne rend que 100 ticks).
const DOWNGRADE_LOW = 0.1;
const DOWNGRADE_HIGH = 0.2;
// Plafond du renfort de haulers (conteneur de source plein, voir targets) : capacité des haulers au plus HAUL_BACKLOG_RATIO fois le besoin estimé. Sans lui, quand
// spawn et extensions sont pleins, les haulers restent pleins, les conteneurs s'engorgent et les renforts s'enchaînent.
const HAUL_BACKLOG_RATIO = 3;
// Marge sur le besoin d'une source pour la taille d'un hauler : haulCapacity ne compte que le chemin du planner,
// pas les livraisons au contrôleur, aux tours et aux extensions éloignées, ni les ticks de ramassage et de livraison.
const HAUL_SHARE_MARGIN = 1.5;
// Ticks entre deux relevés du terrain et des routes sur le chemin d'une source.
const ROUTE_SCAN_INTERVAL = 100;

// Relevé du chemin spawn → source gardé par le planner, par source, gardé jusqu'au reset du global.
const routeScans = {};

// Facteur de fatigue de chaque case du chemin de la source (sans la case du bout, celle du conteneur) :
// 1 sur route, 2 en plaine, 10 en marais ; `roads` vrai si toutes ont leur route. Undefined sans chemin connu.
// Relevé tous les ROUTE_SCAN_INTERVAL ticks, et dès que le planner recalcule le chemin.
function routeTerrain(room, sourceId) {
  const route = room.memory.routes && room.memory.routes[sourceId];
  if (!route) return undefined;
  const cached = routeScans[sourceId];
  if (cached && Game.time - cached.time < ROUTE_SCAN_INTERVAL && cached.route === route.join()) return cached;
  const terrain = room.getTerrain();
  const factors = route.slice(0, -1).map((k) => {
    const x = Math.floor(k / 50);
    const y = k % 50;
    if (room.lookForAt(LOOK_STRUCTURES, x, y).some((s) => s.structureType === STRUCTURE_ROAD)) return 1;
    return terrain.get(x, y) === TERRAIN_MASK_SWAMP ? 10 : 2;
  });
  routeScans[sourceId] = { time: Game.time, route: route.join(), factors, roads: factors.every((f) => f === 1) };
  return routeScans[sourceId];
}

// Ticks pour parcourir ces cases avec `heavy` parties qui fatiguent (WORK, CARRY plein…) et `moves` MOVE :
// chaque MOVE retire 2 de fatigue par tick, une case coûte facteur × parties lourdes.
function travelTime(factors, heavy, moves) {
  return factors.reduce((sum, f) => sum + Math.max(1, Math.ceil(heavy * f / (2 * moves))), 0);
}

// CARRY par MOVE des haulers : 2 seulement quand toutes les routes des sources sont construites ;
// avant, 1:1 pour garder une case par tick chargé en plaine (2:1 hors route : une case tous les 2 ticks).
function haulerRatio(room) {
  const scans = sources.list(room).map((s) => routeTerrain(room, s.id));
  return scans.length && scans.every((s) => s && s.roads) ? 2 : 1;
}

// WORK par MOVE de l'upgrader posté : 4 quand la route du contrôleur est entièrement construite (un seul trajet
// dans sa vie, 2 ticks par case sur route), 2 avant (plaine et marais coûteraient 4 et 20 ticks par case).
function upgraderRatio(room) {
  const scan = routeTerrain(room, room.controller.id);
  return scan && scan.roads ? 4 : 2;
}

// CARRY de l'upgrader posté : un, deux avec un lien au hub.
function upgraderCarry(room) {
  return sources.hubLink(room) ? 2 : 1;
}

// Revenu laissé aux upgraders : hors chantier, la dépense du builder vivant (murs, réparations) est retirée du revenu.
// Sans ça, l'upgrader est taillé sur tout le revenu, le stockage se vide et il attend en pause la moitié du temps.
// Pendant les chantiers sous upgraders.BUILD_PAUSE_RCL, l'amélioration continue avec la part du revenu que les builders
// ne prennent pas (BUILD_SHARE_EARLY) ; dès ce RCL, elle est en pause et le budget ne sert qu'à garder l'effectif.
function upgradeBudget(room, net, work) {
  if (room.find(FIND_MY_CONSTRUCTION_SITES).length) return earlyBuild(room) ? net * (1 - BUILD_SHARE_EARLY) : net;
  return net - (work.builder || 0) * REPAIR_SPEND;
}

// Récolte statique dès le RCL 1 : même un mineur à 2 WORK posé sur la source (4 énergie/tick en continu)
// rapporte bien plus qu'un harvester qui fait l'aller-retour. Sans conteneur, il pose l'énergie au sol.
// Vrai s'il manque un mineur sur la source : moins de MAX_MINER_WORK au total et une case libre pour un de plus.
// `count` ignore les mineurs en fin de vie (leur successeur est lancé à l'avance), `total` les compte :
// au plus un mineur de plus que de cases, le temps que le mourant laisse sa place.
// Cases de plus que le chemin spawn → source (`sourceLen`) pour aller de la source au dépôt des upgraders : au moins
// la ligne droite (`range`), et au moins le chemin spawn → dépôt (`depotLen`) moins l'aller spawn → source
// (inégalité triangulaire). La ligne droite ne voit pas les murs : 32 cases pour 60 de chemin sur W21S25.
function depotDetour(sourceLen, depotLen, range) {
  return Math.max(0, Math.max(range, depotLen - sourceLen) - sourceLen);
}

function needsMiner(source, miners) {
  const m = miners[source.id] || { work: 0, count: 0, total: 0 };
  const spots = sources.spots(source);
  return m.work < MAX_MINER_WORK && m.count < spots && m.total <= spots;
}

// Capacité de transport (CARRY × 50) nécessaire pour suivre la production réelle des mineurs de la source
// (2 énergie/tick par WORK, 10 au plus) sur l'aller-retour spawn ↔ source : aller à vide à une case par tick,
// retour chargé selon le terrain et le profil des haulers (haulerRatio). Comparée à la capacité des haulers
// vivants, et non à leur nombre : ceux nés avant les extensions portent moins qu'un corps neuf.
// Avec un stockage, le surplus y part une fois spawn et extensions pleins : si le stockage est plus loin que le spawn,
// l'écart compte à l'aller et au retour (une case par tick, sur route).
// Le dépôt des upgraders (stockage, ou conteneur du hub avant lui) compte de même : le 2026-12-06 sur W21S25, contrôleur
// dans une poche à 60 cases du spawn, besoin estimé sur les 6 cases spawn → source, 3 haulers pour 6 à 8 nécessaires,
// 10 400 d'énergie au sol aux sources et dépôt vide.
// ponytail: écart estimé (ligne droite ou inégalité triangulaire), sous le trajet réel ; HAUL_SHARE_MARGIN le couvre.
function haulCapacity(room, source, work) {
  if (!work) return 0;
  if (sources.linked(source)) return 0;
  const rate = Math.min(work, MAX_MINER_WORK) * HARVEST_POWER;
  const scan = routeTerrain(room, source.id);
  // Sans route connue : la capacité d'un hauler neuf.
  if (!scan) return buildBody('hauler', room.energyCapacityAvailable, room).filter((p) => p === CARRY).length * CARRY_CAPACITY;
  const d = sources.depot(room);
  const depotRoute = ((room.memory.routes || {})[room.controller.id] || []).length;
  const far = d ? depotDetour(scan.factors.length, depotRoute, source.pos.getRangeTo(d.pos)) : 0;
  return (scan.factors.length + travelTime(scan.factors, haulerRatio(room), 1) + 2 * far) * rate;
}

// Revenu net soutenable de la salle (énergie/tick) : production des mineurs locaux (2 par WORK, 10 au plus par source)
// au prorata du transport assuré (capacité des haulers / besoin), plus les sources distantes, plus le bonus du stockage,
// moins l'entretien des mineurs et transporteurs (`upkeep`). Contrairement à un stock instantané, il ne suit pas
// les pics passagers : les créeps qu'il finance vivent 1 500 ticks.
// ponytail: pertes au sol (decay) et entretien des conteneurs ignorés.
function netIncome(room, miners, carry, remote, upkeep) {
  const list = sources.list(room);
  const work = (s) => (miners[s.id] || { work: 0 }).work;
  const need = list.reduce((sum, s) => sum + haulCapacity(room, s, work(s)), 0);
  const ratio = need ? Math.min(1, (carry || 0) / need) : 1;
  const local = list.reduce((sum, s) => sum + Math.min(work(s), MAX_MINER_WORK) * HARVEST_POWER, 0) * ratio;
  const perEnergy = Memory.enclosed ? ENCLOSED_STORED_PER_ENERGY : STORED_PER_ENERGY;
  const stored = room.storage ? Math.floor(Math.max(room.storage.store[RESOURCE_ENERGY] - upgraders.storageHigh(room), 0) / perEnergy) : 0;
  return local + remoteMining.income(room, remote) + stored - (upkeep || 0);
}

// Vrai si une tour est sous la moitié de son énergie : le petit hauler du spawn (sources.local) ne suit pas (siège),
// ou elle est trop loin de lui.
function towerLow(room) {
  return room.find(FIND_MY_STRUCTURES, {
    filter: (s) => s.structureType === STRUCTURE_TOWER && s.store[RESOURCE_ENERGY] < TOWER_CAPACITY / 2,
  }).length > 0;
}

// Vrai si la salle monte sa coupe avec FORTIFY_BUILDERS : `damaged` (defense.damagedStructure) est un mur ou rempart.
function fortifying(room, damaged) {
  return !!damaged && room.controller.level >= REPAIR_BUILDER_LATE_RCL
    && (damaged.structureType === STRUCTURE_WALL || damaged.structureType === STRUCTURE_RAMPART)
    && !!room.storage && room.storage.store[RESOURCE_ENERGY] > FORTIFY_FLOOR;
}

// Vrai si une structure (hors murs et remparts) est sous REPAIR_RATIO de ses points de vie et qu'aucune tour
// ne l'entretiendra : un builder vient alors la réparer.
function needsRepair(room) {
  if (room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER }).length) return false;
  return room.find(FIND_STRUCTURES, {
    filter: (s) => s.hits < s.hitsMax * REPAIR_RATIO
      && s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART
      && s.structureType !== 'terminalNode',
  }).length > 0;
}


// Vrai si une voisine où l'éclaireur peut aller (scout.exits) est inconnue ou pas revue depuis SCOUT_REFRESH ticks :
// un éclaireur part la rafraîchir (et erre plus loin pendant sa vie, ce qui alimente aussi l'expansion).
// Sinon aucun : il ne ferait que coûter. Les voisines où il ne va jamais resteraient inconnues pour toujours.
// Aussi une voisine fermée par des joueurs à revoir (intel.unseen), salle à keepers comprise : elle ne rouvre qu'à son passage.
function needsScout(room) {
  if (Object.values(Game.map.describeExits(room.name) || {}).some(intel.unseen)) return true;
  return scout.exits(room.name).some((name) => {
    const i = intel.get(name);
    return !i || Game.time - i.time > SCOUT_REFRESH;
  });
}

// Vrai si le contrôleur risque de rétrograder. L'état est gardé dans room.memory.downgrade
// (lu aussi par les builders) pour ne pas osciller autour du seuil.
function downgrading(room) {
  const ratio = room.controller.ticksToDowngrade / CONTROLLER_DOWNGRADE[room.controller.level];
  if (ratio < DOWNGRADE_LOW) room.memory.downgrade = true;
  else if (ratio > DOWNGRADE_HIGH) delete room.memory.downgrade;
  return !!room.memory.downgrade;
}

// Gardes voulus pour la salle jeune `young` sans tour, envoyés par `home` : 1 en poste sans hostile (contre un claimer
// qui viendrait), aucun si des hostiles armés y sont passés depuis peu (expansion.raided). Salle en mode sans échec :
// les hostiles n'y font rien, assez de gardes pour que leur tir dépasse le soin hostile (reprise d'E24S3). Sinon
// le plus petit nombre qui abat les hostiles présents (remoteMining.beats), aucun si même MAX_GUARDS perdent : ils
// mourraient sans rien tuer (9 gardes envoyés un à un dans E24S3 face au raid de deadlydd, le 2026-11-26).
// ponytail: beats compte des corps de tueur ; une salle d'origine sous 5 500 de capacité envoie des gardes plus faibles.
function guards(young, home) {
  if (young.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === STRUCTURE_TOWER }).length) return 0;
  const hostiles = intel.threats(young);
  if (!hostiles.length) return expansion.raided(young) ? 0 : 1;
  const f = intel.force(hostiles);
  // Tir d'un garde neuf, boost du lab compris (boost.factor, mode guerre).
  const ranged = remoteMining.KILLER_BODY.filter((p) => p === RANGED_ATTACK).length;
  const unit = ranged * RANGED_ATTACK_POWER * boost.factor(home, ranged);
  const safe = young.controller.safeMode;
  for (let n = 1; n <= MAX_GUARDS; n++) {
    if (safe ? n * unit > f.heal : remoteMining.beats(f, remoteMining.KILLER_HITS, n, n * unit)) return n;
  }
  return 0;
}

// Effectifs voulus par rôle, dans l'ordre de priorité. Les harvesters ne servent plus qu'en urgence (voir run).
// Haulers avant mineurs : ils suivent les WORK déjà posés, ce qui alterne mineur et hauler au démarrage
// au lieu de payer tous les mineurs avant de pouvoir transporter.
// `remoteNeed` : sources distantes à qui il manque un mineur ou du transport (remoteMining.missing).
// `net` : revenu net (netIncome) ; `work` : WORK vivants des upgraders et des builders.
// Upgraders et builders se partagent le revenu sans se le disputer : pendant les chantiers, tout va aux builders et aucun upgrader n'est créé (dès upgraders.BUILD_PAUSE_RCL ; avant, partage BUILD_SHARE_EARLY) ; ensuite les builders deviennent upgraders.
// Un upgrader de plus seulement si son corps entre dans le revenu (revenu / consommation par WORK) : sans ça,
// un dernier corps de MIN_UPGRADER_WORK fait dépasser le revenu et vide le stockage jusqu'à la pause.
// Builders : un créep de plus tant que les WORK vivants restent sous revenu / consommation par WORK.
function targets(room, roomCounts, miners, carry, remoteNeed, net, work) {
  const list = sources.list(room);
  const expanding = Memory.expansion && Memory.expansion.from === room.name;
  const young = expansion.supported(room);
  const contested = young && expansion.raided(young);
  // downgrading avant paused : il pose le drapeau qui lève la pause.
  const urgent = downgrading(room);
  const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
  // Tout chantier, murs et remparts compris : les builders prennent le revenu, l'amélioration attend la fin
  // des chantiers (voir upgrader.paused). Les réparations ne comptent pas : ensuite, l'amélioration reprend à fond.
  const building = sites.length > 0;
  // Chantiers sous upgraders.BUILD_PAUSE_RCL : revenu partagé (BUILD_SHARE_EARLY), upgraders créés comme hors chantier.
  const shared = building && earlyBuild(room);
  const up = roomCounts.upgrader || 0;
  // Plus petit corps d'upgrader possible ici : avant les extensions, la capacité ne permet pas MIN_UPGRADER_WORK.
  const step = Math.min(MIN_UPGRADER_WORK, buildBody('upgrader', room.energyCapacityAvailable, room).filter((p) => p === WORK).length);
  const upNet = upgradeBudget(room, net, work);
  const full = depotFull(room);
  const funded = full || (up ? (work.upgrader || 0) + step <= upNet / UPGRADE_SPEND : upNet > 0);
  // Rétrogradation proche : au moins un upgrader, même pendant les chantiers.
  // Pendant les chantiers, l'effectif voulu avant eux (room.memory.upgraders) est maintenu : les upgraders
  // en fin de vie sont remplacés, seule l'augmentation attend la fin des chantiers.
  // Vigilance (defense.vigil, mode sans échec indisponible) : un seul upgrader, l'énergie reste à la défense.
  const maxUp = defense.vigil(room) ? 1 : upgraders.spots(room);
  // En pause (stockage bas, chantiers) avec des liens : un upgrader quand même, lui seul vide le lien du hub dans le stockage.
  const paused = upgraders.paused(room);
  const pump = paused && !up && !!sources.hubLink(room) && !defense.intruders(room).length;
  const local = sources.local(room);
  const moreUp = up < maxUp && (pump
    || (!paused && ((urgent && !up) || (building && !shared ? up < (room.memory.upgraders || 0) : funded))));
  const upgrader = up + (moreUp ? 1 : 0);
  if (!building || shared) room.memory.upgraders = upgrader;
  const need = list.reduce((sum, s) => sum + haulCapacity(room, s, (miners[s.id] || {}).work), 0);
  const bd = roomCounts.builder || 0;
  // Au moins un builder pendant les chantiers, même à revenu nul. Sans chantier, un seul s'il reste à réparer
  // (murs et remparts montés en parallèle de l'amélioration) ou une barrière à remplacer.
  const damaged = defense.damagedStructure(room);
  const builder = building ? bd + (!bd || (work.builder || 0) < (shared ? net * BUILD_SHARE_EARLY : net) / BUILD_SPEND ? 1 : 0)
    : fortifying(room, damaged) ? (defense.exposed(room) ? FORTIFY_BUILDERS_WAR : FORTIFY_BUILDERS)
      : (damaged || room.memory.swapBarrier || needsRepair(room) ? 1 : 0);
  return {
    // Haulers puis mineurs (alternés) en tête, défense comprise : un défenseur ou un gardien (144 à 150 ticks de spawn) sur chaque
    // spawn laissait une source sans mineur (E25S3, 2026-11-28, siège de deadlydd, extensions à 20 %).
    // Un hauler de plus tant que la capacité des haulers vivants reste sous le besoin, ou qu'un conteneur
    // de source sans lien est plein (à moitié plein, le seuil créait un hauler de trop ; trajets plus lents ou plus longs que prévu : fatigue hors route, livraisons au contrôleur),
    // dans la limite de HAUL_BACKLOG_RATIO fois le besoin. Source liée exclue : un hauler de plus coûterait plus que ce stock,
    // ramassé en passant par ceux qui existent.
    // Au moins un, petit, pour le spawn et les extensions quand les sources sont plus proches que le stockage (sources.local).
    hauler: Math.max(need && room.memory.storageLow ? STORAGE_LOW_HAULERS : 0, local ? 1 : 0, (roomCounts.hauler || 0)
      + (need > (carry || 0)
        || (!full && (carry || 0) < need * HAUL_BACKLOG_RATIO
          && list.some((s) => { const box = sources.container(s); return box && !sources.sourceLink(s) && box.store.getFreeCapacity(RESOURCE_ENERGY) === 0; }))
        ? 1 : 0)),
    miner: (roomCounts.miner || 0) + (list.some((s) => needsMiner(s, miners)) ? 1 : 0),
    // Selon la menace que les tours ne couvrent pas (voir defense.defenders).
    defender: defense.defenders(room),
    // Rétrogradation proche : les upgraders passent juste après les défenseurs (une clé déjà posée garde sa place).
    // ponytail: tous les upgraders voulus passent en tête, pas seulement le premier ; l'urgence harvester couvre la famine.
    ...(urgent ? { upgrader } : {}),
    // Sources toutes liées (aucun hauler voulu) : un filler remplit spawn, extensions et tours depuis le stockage.
    // Lien du hub et de chaque source exigés : sinon un besoin nul veut dire « pas de mineur actif » (mineur en fin de vie
    // sur une source sans lien), et c'est le mineur qui doit passer, pas 81 ticks de spawn de filler.
    // Spawn rempli depuis les sources (sources.local) : seulement en secours, pour une tour presque vide.
    filler: room.storage && sources.hubLink(room) && !need && list.every((s) => sources.sourceLink(s))
      && (!local || towerLow(room)) ? 1 : 0,
    // Juste après l'économie de base : sans mode sans échec, la coupe ne tient que par eux face à un raid boosté.
    warden: defense.vigil(room) ? WARDENS : 0,
    // Expansion et soutien d'une salle jeune avant la récolte distante, qui ne prend alors que le temps de spawn restant.
    // Le 2026-11-25, le claimer d'un voisin est entré dans E24S3 5 ticks après que nous l'avons prise.
    claimer: expanding && !expansion.claimed() ? 1 : 0,
    guard: young ? guards(young, room) : 0,
    // Salle jeune tenue par des hostiles ou passée par eux depuis peu (expansion.raided) : ni carrier ni pioneer.
    // Carriers seulement au-dessus de la réserve du stockage (carrier.reserve).
    carrier: young && !contested && room.storage.store[RESOURCE_ENERGY] > carrier.reserve(room) ? CARRIERS : 0,
    pioneer: young ? (contested ? 0 : PIONEERS) : expanding && expansion.claimed() ? 2 : 0,
    // Après la récolte locale : il rend ses sources à la salle distante envahie.
    remoteDefender: remoteMining.invaded(room) ? 1 : 0,
    // Tueur de keepers avant builders et upgraders : son successeur part à temps (remplacé à l'avance selon son trajet).
    // Placé après eux, l'upgrader prenait le spawn libéré et la salle à keepers restait ~85 ticks sans tueur (E25S4, 2026-11-23).
    // Un tueur pour les keepers, jusqu'à trois contre des Invaders qu'un seul n'abat pas (remoteMining.killersWanted).
    keeperKiller: remoteMining.killersWanted(room),
    // Builders avant upgraders : chaque structure (extensions d'abord) améliore la salle plus tôt.
    builder,
    upgrader,
    // Un éclaireur suffit à tenir les renseignements à jour, et seulement s'il a encore une utilité.
    // Aucun sous menace : le 2026-11-30, 5 éclaireurs d'E25S3 sont morts en traversant le siège de deadlydd.
    scout: needsScout(room) && !defense.threats(room).length ? 1 : 0,
    // Récolte distante dès le RCL 2, en dernier : elle ne prend que le temps de spawn laissé libre par le reste.
    // Salle à keepers : mineurs et transporteurs n'y vont qu'avec son tueur, demandé plus haut (remoteMining.missing).
    // Transporteur avant mineur, comme dans la salle : les deux alternent source par source.
    remoteHauler: (roomCounts.remoteHauler || 0) + (remoteNeed.hauler ? 1 : 0),
    remoteMiner: (roomCounts.remoteMiner || 0) + (remoteNeed.miner ? 1 : 0),
    // Un constructeur distant tant qu'une salle distante a des chantiers de route ou des routes abîmées.
    remoteBuilder: remoteMining.roadWork(room) ? 1 : 0,
    // Réservation en tout dernier : elle double le débit des sources distantes déjà tenues.
    reserver: (roomCounts.reserver || 0) + (remoteNeed.reserver ? 1 : 0),
    // Minerai après toute l'économie d'énergie : un mineur, et un transporteur quand le conteneur vaut un voyage.
    mineralMiner: mineralMiner.wanted(room) ? 1 : 0,
    mineralHauler: mineralHauler.ready(room) ? 1 : 0,
  };
}

const cost = (parts) => parts.reduce((sum, part) => sum + BODYPART_COST[part], 0);

// Répète le motif autant que l'énergie et la taille maximale d'un créep (50 parties) le permettent,
// puis complète avec le premier reste de `rest` qui rentre encore : pas d'énergie inutilisée.
function repeat(unit, energy, rest = []) {
  const units = Math.min(Math.floor(energy / cost(unit)), Math.floor(MAX_CREEP_SIZE / unit.length));
  const body = [];
  for (let i = 0; i < units; i++) body.push(...unit);
  const left = energy - units * cost(unit);
  const extra = rest.find((parts) => cost(parts) <= left && body.length + parts.length <= MAX_CREEP_SIZE);
  if (body.length && extra) body.push(...extra);
  return body;
}

// Corps du rôle pour `energy` ; `room` adapte l'upgrader et le hauler à leur salle, `sourceId` le mineur à son chemin,
// `target` le mineur distant à sa salle (réservée ou non).
function buildBody(role, energy, room, sourceId, target) {
  if (role === 'miner') {
    // Un CARRY pour verser la récolte dans le lien de la source, s'il est construit.
    const source = sourceId && Game.getObjectById(sourceId);
    const carry = source && sources.sourceLink(source) ? [CARRY] : [];
    energy -= carry.length * BODYPART_COST[CARRY];
    const work = Math.min(Math.floor((energy - BODYPART_COST[MOVE]) / BODYPART_COST[WORK]), MAX_MINER_WORK);
    if (work <= 0) return [];
    // Le mineur ne se déplace qu'une fois jusqu'à son conteneur : MOVE choisis, dans l'énergie restante,
    // pour minimiser temps de spawn / vie productive (durée de vie moins le trajet) sur le chemin réel.
    // Sans chemin connu, un seul MOVE.
    const scan = room && sourceId && routeTerrain(room, sourceId);
    const maxMoves = Math.min(work, Math.floor((energy - work * BODYPART_COST[WORK]) / BODYPART_COST[MOVE]));
    let moves = 1;
    let best = Infinity;
    for (let m = 1; m <= maxMoves; m++) {
      const travel = scan ? travelTime(scan.factors, work, m) : 0;
      const score = (work + m) / (CREEP_LIFE_TIME - travel);
      if (score < best) {
        best = score;
        moves = m;
      }
    }
    return [...Array(work).fill(WORK), ...carry, ...Array(moves).fill(MOVE)];
  }
  if (role === 'hauler' || role === 'filler') {
    return room && haulerRatio(room) === 2 ? repeat([CARRY, CARRY, MOVE], energy, [[CARRY, MOVE]]) : repeat([CARRY, MOVE], energy);
  }
  // Rôles distants, hors route : un MOVE par partie, une case par tick (chargé pour le transporteur).
  // Mineur distant : un CARRY pour construire et réparer son conteneur, plus de quoi vider la source
  // (3 WORK non réservée, 5 réservée : 550 → 3 WORK, 850 → 5 WORK). CARRY en dernier : les premières parties tombent
  // d'abord, et en tête il était détruit par le premier tir de keeper. Le 2026-11-24 sur E25S4, un mineur sans CARRY est
  // resté 2 299 ticks sur son conteneur sans le réparer, jusqu'à le perdre (4 995 d'énergie pour le refaire).
  if (role === 'remoteMiner') {
    const carry = cost([CARRY, MOVE]);
    const work = repeat([WORK, MOVE], Math.min(energy - carry, remoteMining.minerWork(target) * cost([WORK, MOVE])));
    return work.length ? [...work, MOVE, CARRY] : [];
  }
  if (role === 'reserver') {
    const unit = remoteMining.RESERVER_UNIT;
    return energy >= remoteMining.RESERVER_UNITS * cost(unit) ? [].concat(...Array(remoteMining.RESERVER_UNITS).fill(unit)) : [];
  }
  // Transporteur distant : 2 CARRY par MOVE une fois la route jusqu'à sa source entièrement construite.
  if (role === 'remoteHauler') {
    return room && remoteMining.paved(room, sourceId)
      ? repeat([CARRY, CARRY, MOVE], energy, [[CARRY, MOVE]]) : repeat([CARRY, MOVE], energy);
  }
  // Constructeur distant : corps polyvalent, 4 motifs au plus (les chantiers de route sont posés 5 par 5).
  // Minerai, hors route : le mineur ne fait qu'un trajet (2 WORK par MOVE), le transporteur avance d'une case par tick chargé.
  if (role === 'mineralMiner') return repeat([WORK, WORK, MOVE], energy);
  if (role === 'mineralHauler') return repeat([CARRY, MOVE], Math.min(energy, mineralHauler.LOAD / CARRY_CAPACITY * cost([CARRY, MOVE])));
  if (role === 'keeperKiller') {
    return cost(remoteMining.KILLER_BODY) <= energy ? remoteMining.KILLER_BODY.slice() : [];
  }
  if (role === 'remoteBuilder') return repeat([WORK, CARRY, MOVE], Math.min(energy, 4 * cost([WORK, CARRY, MOVE])));
  // Cœur d'Invader (100 000 PV, sans créep ni tour) : ATTACK au contact, 3 fois les dégâts d'un RANGED_ATTACK.
  if (role === 'remoteDefender' && intel.get(target) && intel.get(target).core) return repeat([ATTACK, MOVE], energy);
  if (role === 'defender' || role === 'remoteDefender') return repeat([RANGED_ATTACK, MOVE], energy);
  // Gardien : 2 ATTACK par MOVE (une case par tick sur route, deux en plaine), 32 ATTACK au plus.
  if (role === 'warden') return repeat([ATTACK, ATTACK, MOVE], energy);
  if (role === 'guard') {
    return cost(remoteMining.KILLER_BODY) <= energy ? remoteMining.KILLER_BODY.slice()
      : repeat([RANGED_ATTACK, MOVE], Math.min(energy, GUARD_UNITS * cost([RANGED_ATTACK, MOVE])));
  }
  if (role === 'carrier') return repeat([CARRY, MOVE], energy);
  if (role === 'scout') return [MOVE];
  // Claimer : 5 MOVE si l'énergie le permet (850), de quoi annuler la fatigue du CLAIM en marais (10) : une case
  // par tick sur tout terrain. Avec un seul MOVE (5 ticks par case de marais), il mourait avant d'arriver
  // (CREEP_CLAIM_LIFE_TIME 600) sur un trajet de 10 salles (expansion.ENCLOSED_DISTANCE).
  if (role === 'claimer') {
    const moves = Math.min(5, Math.floor((energy - BODYPART_COST[CLAIM]) / BODYPART_COST[MOVE]));
    return moves > 0 ? [CLAIM, ...Array(moves).fill(MOVE)] : [];
  }
  // Upgrader nourri au dépôt du contrôleur (tas puis conteneur) : il ne bouge plus une fois posté,
  // donc surtout des WORK, un seul CARRY et un MOVE pour upgraderRatio WORK (à 2 : 300 → 2 WORK, 550 → 4 WORK,
  // 800 → 6 WORK ; à 4 : 2 300 → 20 WORK).
  if (role === 'upgrader' && room && sources.depot(room) && energy >= BODYPART_COST[CARRY] + 250) {
    const per = upgraderRatio(room);
    // Deuxième CARRY avec un lien au hub : il en verse aussi le surplus au stockage (upgrader.run).
    const carry = upgraderCarry(room);
    const budget = energy - carry * BODYPART_COST[CARRY];
    const moves = (w) => Math.ceil(w / per);
    let work = MAX_CREEP_SIZE - 1;
    while (work * BODYPART_COST[WORK] + moves(work) * BODYPART_COST[MOVE] > budget || carry + work + moves(work) > MAX_CREEP_SIZE) work--;
    return [...Array(carry).fill(CARRY), ...Array(work).fill(WORK), ...Array(moves(work)).fill(MOVE)];
  }
  if (role === 'builder' && room && !room.find(FIND_MY_CONSTRUCTION_SITES).length) {
    const units = room.controller.level >= REPAIR_BUILDER_LATE_RCL ? REPAIR_BUILDER_UNITS_LATE : REPAIR_BUILDER_UNITS;
    energy = Math.min(energy, units * cost([WORK, CARRY, MOVE]));
  }
  // Polyvalent : le reste devient un WORK de plus (300 → 2 WORK, 550 → 3 WORK).
  return repeat([WORK, CARRY, MOVE], energy, [[WORK, MOVE], [WORK]]);
}

// Rôle à créer en urgence, ou undefined : personne pour remplir spawn et extensions (ou haulers sans mineur pour les
// alimenter, filler sans stock, `fed`). Mineur vivant et hauler voulu : le hauler suffit. Sinon récolteur.
// Le 2026-11-24 sur E25S3, deux haulers morts ensemble pendant que les deux spawns créaient des transporteurs distants :
// un harvester de 3 350 à la place d'un hauler de 1 050.
// Filler voulu (sources toutes liées) et stock au stockage (`stocked`) : le filler suffit. Le 2026-12-10 sur W21S25, sans
// hauler, le filler en fin de vie ne comptait plus : un harvester de 1 800 a vidé les extensions, et son successeur est
// né avec 300 d'énergie (4 CARRY), extensions à sec pendant toute sa vie.
function emergencyRole(counts, wanted, fed, stocked) {
  if (counts.harvester || fed || (counts.hauler && counts.miner)) return undefined;
  if (wanted.filler && stocked) return 'filler';
  return counts.miner && wanted.hauler ? 'hauler' : 'harvester';
}

module.exports.emergencyRole = emergencyRole;
module.exports.fortifying = fortifying;
module.exports.depotDetour = depotDetour;

module.exports.run = function () {
  // Effectifs actuels par salle puis par rôle, WORK et nombre de mineurs par source, capacité des haulers par salle.
  const counts = {};
  const carry = {};
  const addCarry = (room, body) => {
    carry[room] = (carry[room] || 0) + body.filter((p) => (p.type || p) === CARRY).length * CARRY_CAPACITY;
  };
  const miners = {};
  // Par source distante : WORK des remoteMiner et capacité CARRY des remoteHauler vivants (hors fin de vie).
  const remote = {};
  const addRemote = (role, sourceId, body) => {
    const r = remote[sourceId] = remote[sourceId] || { work: 0, carry: 0 };
    const count = (part) => body.filter((p) => (p.type || p) === part).length;
    if (role === 'remoteMiner') r.work += count(WORK);
    else r.carry += count(CARRY) * CARRY_CAPACITY;
  };
  // Reservers vivants (hors fin de vie) par salle visée.
  const reservers = {};
  const addMiner = (sourceId, body, dying) => {
    const m = miners[sourceId] = miners[sourceId] || { work: 0, count: 0, total: 0 };
    m.total++;
    if (dying) return;
    m.work += body.filter((p) => (p.type || p) === WORK).length;
    m.count++;
  };
  // Par salle : entretien (énergie/tick) des mineurs et transporteurs, WORK vivants des upgraders et des builders.
  const upkeep = {};
  const addUpkeep = (room, body) => {
    const parts = body.map((p) => p.type || p);
    // Un créep avec CLAIM ne vit que CREEP_CLAIM_LIFE_TIME ticks.
    upkeep[room] = (upkeep[room] || 0) + cost(parts) / (parts.includes(CLAIM) ? CREEP_CLAIM_LIFE_TIME : CREEP_LIFE_TIME);
  };
  const work = {};
  const addWork = (room, role, body) => {
    const w = work[room] = work[room] || {};
    w[role] = (w[role] || 0) + body.filter((p) => (p.type || p) === WORK).length;
  };
  for (const name in Game.creeps) {
    const creep = Game.creeps[name];
    const room = creep.memory.room || creep.room.name;
    counts[room] = counts[room] || {};
    // Créep en fin de vie (il lui reste moins que le trajet plus la durée de spawn) : déjà compté comme absent,
    // pour que son successeur arrive quand il meurt au lieu de laisser son poste vide.
    // Trajet noté à l'arrivée par les mineurs et l'upgrader ; les transporteurs n'ont pas de poste fixe,
    // seule la durée de spawn compte. Tueur de keepers jamais entré dans sa salle (fermée, il attend chez lui) :
    // sans trajet noté, il comptait jusqu'à sa mort et son successeur partait trop tard. Le 2026-11-23, mort 10 ticks
    // après la réouverture d'E25S4, tueur suivant arrivé 259 ticks après elle.
    const remoteRole = creep.memory.role === 'remoteMiner' || creep.memory.role === 'remoteHauler';
    const lead = ['hauler', 'remoteHauler', 'filler', 'defender', 'warden'].includes(creep.memory.role) ? 0
      : creep.memory.role === 'keeperKiller' ? creep.memory.travel || 0
        // Mineur : plus le plus long spawn possible (MINER_SPAWN_WAIT), pour qu'un spawn se libère à temps.
        : creep.memory.role === 'miner' && creep.memory.travel !== undefined ? creep.memory.travel + MINER_SPAWN_WAIT : creep.memory.travel;
    const dying = lead !== undefined && creep.ticksToLive <= lead + creep.body.length * CREEP_SPAWN_TIME;
    // Ancien builder devenu upgrader, travail de builder revenu : compté builder dès ce tick. Il ne reprend son rôle
    // qu'après le spawner (upgrader.run, même condition) : sans ça, un builder neuf au premier tick de chaque lot.
    const role = creep.memory.role === 'upgrader' && creep.name.startsWith('builder-') && creep.room.name === room
      && upgraders.builderWork(creep.room) ? 'builder' : creep.memory.role;
    // Upgrader, filler, tueur de keepers, défenseur et gardien en fin de vie ne comptent plus : leur successeur prend
    // la relève sans trou. Le 2026-11-28, le défenseur d'E25S3 est mort de vieillesse pendant que l'équipe de deadlydd
    // entrait par l'ouest, sans remplaçant : le spawn venait de partir sur un builder.
    // Hauler seul à remplir le spawn (sources.local) : de même.
    const relieved = ['upgrader', 'filler', 'keeperKiller', 'defender', 'warden'].includes(role)
      || (role === 'hauler' && creep.room.name === room && sources.local(creep.room));
    if (!(dying && relieved)) {
      counts[room][role] = (counts[room][role] || 0) + 1;
    }
    if (creep.memory.role === 'miner') addMiner(creep.memory.sourceId, creep.body, dying);
    if (creep.memory.role === 'hauler' && !dying) addCarry(room, creep.body);
    if (remoteRole && !dying) addRemote(creep.memory.role, creep.memory.sourceId, creep.body);
    if (creep.memory.role === 'reserver' && !dying) reservers[creep.memory.target] = (reservers[creep.memory.target] || 0) + 1;
    // Mineur ou transporteur distant dont la salle est fermée (Invaders, hostiles) : déjà payé, il attend chez lui
    // et n'est pas remplacé tant qu'elle l'est (remoteMining.missing). Son entretien n'est pas déduit : le revenu distant
    // tombe à 0 pendant la fermeture, son coût aussi. Sans ça, upgradeWork tombait à 3 au lieu de ~16 (E25S3, 2026-11-21).
    const idle = remoteRole && !intel.safe(creep.memory.target);
    if (ECONOMY_ROLES.includes(creep.memory.role) && !idle) addUpkeep(room, creep.body);
    if (role === 'builder' || (role === 'upgrader' && !dying)) addWork(room, role, creep.body);
  }

  // WORK d'upgraders que le revenu finance, lu par builder.run avant de reconvertir un builder sans chantier.
  // Revenu brut : le builder qui se reconvertit cesse ses réparations, leur dépense (REPAIR_SPEND) disparaît avec.
  // Recalculé à chaque tick, pas seulement quand un spawn est libre : au tick où un hauler en fin de vie est remplacé,
  // ni lui ni son successeur ne comptent, le revenu tombe sous 0, et la valeur restait figée (-2 sur E25S3)
  // pendant tout le spawn du successeur, ~100 ticks sans reconversion possible.
  // ponytail: les réparations des autres builders sont ignorées (un seul hors chantier, voir targets).
  for (const room of Object.values(Game.rooms)) {
    if (!room.controller || !room.controller.my) continue;
    attempt(`spawner ${room.name}`, () => {
      const net = netIncome(room, miners, carry[room.name], remote, upkeep[room.name]);
      room.memory.upgradeWork = Math.floor(net / UPGRADE_SPEND);
    });
  }

  // Un spawn en erreur (une salle) ne doit pas empêcher les autres salles de créer leurs créeps.
  for (const name in Game.spawns) {
    const spawn = Game.spawns[name];
    if (spawn.spawning) continue;
    attempt(`spawner ${spawn.room.name}`, () => spawnFrom(spawn));
  }

  // Choisit le rôle manquant de la salle du spawn et le crée.
  function spawnFrom(spawn) {
    const room = spawn.room;
    const roomCounts = counts[room.name] = counts[room.name] || {};

    const stocked = !!room.storage && room.storage.store[RESOURCE_ENERGY] > 0;
    const fed = roomCounts.filler && stocked;
    const remoteNeed = remoteMining.missing(room, remote, reservers);
    const net = netIncome(room, miners, carry[room.name], remote, upkeep[room.name]);
    const wanted = targets(room, roomCounts, miners, carry[room.name], remoteNeed, net, work[room.name] || {});
    const role = emergencyRole(roomCounts, wanted, fed, stocked) || Object.keys(wanted).find((r) => (roomCounts[r] || 0) < wanted[r]);
    if (!role) return;

    const memory = { role, room: room.name };
    if (role === 'miner') {
      // Source la moins équipée d'abord : sinon la première source de la liste prend tous les mineurs
      // (jusqu'à MAX_MINER_WORK ou ses cases libres) avant que la seconde n'en reçoive un.
      const work = (s) => (miners[s.id] || { work: 0 }).work;
      const free = sources.list(room).filter((s) => needsMiner(s, miners)).sort((a, b) => work(a) - work(b))[0];
      if (!free) return;
      memory.sourceId = free.id;
    }
    const young = expansion.supported(room);
    if (['pioneer', 'carrier', 'guard'].includes(role) && young) memory.target = young.name;
    else if (role === 'claimer' || role === 'pioneer') memory.target = Memory.expansion.target;
    if (role === 'reserver') memory.target = remoteNeed.reserver;
    if (role === 'remoteBuilder') memory.target = remoteMining.roadWork(room);
    if (role === 'remoteDefender') memory.target = remoteMining.invaded(room);
    if (role === 'keeperKiller') memory.target = remoteMining.keeperRooms(room)[0];
    if (role === 'remoteMiner' || role === 'remoteHauler') {
      const source = role === 'remoteMiner' ? remoteNeed.miner : remoteNeed.hauler;
      Object.assign(memory, { target: source.room, sourceId: source.id, x: source.x, y: source.y });
    }
    // Premier mineur ou premier hauler de la salle : créé avec l'énergie disponible au lieu d'attendre la capacité
    // pleine, la récolte démarre plus tôt. Au moins l'énergie que le spawn régénère seul (300) : pas de corps minuscule.
    const startup = ['miner', 'hauler', 'filler'].includes(role) && !roomCounts[role];
    // Harvester (urgence) : avec l'énergie disponible.
    let energy = role === 'harvester' ? room.energyAvailable
      : startup ? Math.min(room.energyCapacityAvailable, Math.max(SPAWN_ENERGY_CAPACITY, room.energyAvailable))
        : room.energyCapacityAvailable;
    // Hauler plafonné au besoin de la source la plus exigeante, avec la marge HAUL_SHARE_MARGIN : à la capacité
    // pleine de la salle, il porte plusieurs fois la production et paie son entretien pour rien. Le renfort
    // (conteneur plein) couvre les écarts. Les sources liées (besoin nul) ne comptent pas.
    if (role === 'hauler') {
      const share = Math.max(sources.local(room) ? room.energyCapacityAvailable * LOCAL_HAULER_SHARE : 0, HAUL_SHARE_MARGIN
        * Math.max(0, ...sources.list(room).map((s) => haulCapacity(room, s, (miners[s.id] || {}).work))));
      const ratio = haulerRatio(room);
      const units = Math.max(1, Math.ceil(share / (ratio * CARRY_CAPACITY)));
      energy = Math.min(energy, units * (ratio * BODYPART_COST[CARRY] + BODYPART_COST[MOVE]));
    }
    // Transporteur distant : la capacité qui manque à sa source (remoteMining.missing), pas le corps plein.
    if (role === 'remoteHauler') {
      const ratio = remoteMining.paved(room, memory.sourceId) ? 2 : 1;
      const units = Math.ceil(remoteNeed.haulerCarry / (ratio * CARRY_CAPACITY));
      energy = Math.min(energy, units * (ratio * BODYPART_COST[CARRY] + BODYPART_COST[MOVE]));
    }
    // Filler : de quoi remplir la moitié de la capacité de la salle par trajet.
    if (role === 'filler') {
      const ratio = haulerRatio(room);
      const units = Math.ceil(room.energyCapacityAvailable / 2 / (ratio * CARRY_CAPACITY));
      energy = Math.min(energy, units * (ratio * BODYPART_COST[CARRY] + BODYPART_COST[MOVE]));
    }
    // Upgrader : corps au manque de WORK, pas à la capacité de la salle (deux corps pleins de 14 WORK dépensaient 28/tick
    // pour ~20 de revenu, jusqu'à la pause du stockage bas).
    if (role === 'upgrader') {
      const roomWork = work[room.name] || {};
      const lack = Math.floor(upgradeBudget(room, net, roomWork) / UPGRADE_SPEND - (roomWork.upgrader || 0));
      // Dépôt plein (depotFull) : corps plein, le stock suffit à le nourrir. En pause : il ne fait que vider le lien du hub.
      const parts = upgraders.paused(room) ? MIN_UPGRADER_WORK : depotFull(room) ? MAX_CREEP_SIZE : Math.max(lack, MIN_UPGRADER_WORK);
      energy = Math.min(energy, upgraderCarry(room) * BODYPART_COST[CARRY] + parts * BODYPART_COST[WORK] + Math.ceil(parts / upgraderRatio(room)) * BODYPART_COST[MOVE]);
    }
    const body = buildBody(role, energy, room, memory.sourceId, memory.target);
    if (!body.length) return;
    // Upgrader boosté au lab s'il a de quoi (composé et énergie) : il y passe avant son poste.
    // Garde boosté au tir pendant une guerre (lab en mode tir, voir boost).
    if (role === 'upgrader' && boost.parts(room, body.filter((p) => p === WORK).length)) memory.boost = true;
    if (role === 'guard' && Memory.war && boost.parts(room, body.filter((p) => p === RANGED_ATTACK).length)) memory.boost = true;
    if (spawn.spawnCreep(body, `${role}-${spawn.name}-${Game.time}`, { memory }) === OK) {
      roomCounts[role] = (roomCounts[role] || 0) + 1;
      if (role === 'miner') addMiner(memory.sourceId, body);
      if (role === 'hauler') addCarry(room.name, body);
      if (role === 'remoteMiner' || role === 'remoteHauler') addRemote(role, memory.sourceId, body);
      if (role === 'reserver') reservers[memory.target] = (reservers[memory.target] || 0) + 1;
      if (ECONOMY_ROLES.includes(role)) addUpkeep(room.name, body);
      if (role === 'builder' || role === 'upgrader') addWork(room.name, role, body);
    }
  }
};
