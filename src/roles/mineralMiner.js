const move = require('../move');
const sources = require('../sources');
const remoteMining = require('../remoteMining');
const boost = require('../boost');

// Au-delà de ce stock (stockage et terminal), plus de nouveau mineur : les ventes ne suivent pas.
const MINERAL_STOCK = 100000;

const extractor = (mineral) => mineral.pos.lookFor(LOOK_STRUCTURES).find((s) => s.structureType === STRUCTURE_EXTRACTOR);

// Place libre du conteneur sous laquelle aucun mineur n'est créé : il attendrait le transporteur sans récolter.
// Le 2026-11-28 à E25S3, un mineur de 32 WORK est sorti pour un conteneur à 1 992 / 2 000 de H.
const BOX_ROOM = 500;

// Vrai s'il faut un mineur de minerai : extracteur et conteneur construits, conteneur pas plein (BOX_ROOM),
// gisement non épuisé, stockage pas vide (boost.scarce).
function wanted(room) {
  const mineral = room.find(FIND_MINERALS)[0];
  const box = mineral && sources.container(mineral);
  return !!mineral && mineral.mineralAmount > 0 && !!room.storage && !boost.scarce(room)
    && !!extractor(mineral) && !!box && box.store.getFreeCapacity() >= BOX_ROOM
    && (room.storage.store[mineral.mineralType] || 0)
      + ((room.terminal && room.terminal.store[mineral.mineralType]) || 0) < MINERAL_STOCK;
}

// Se poste sur le conteneur du minerai et récolte à chaque fin de recharge de l'extracteur.
// Gisement épuisé (il se régénère en 50 000 ticks) : se recycle au spawn au lieu de coûter son entretien.
function run(creep) {
  const mineral = creep.room.find(FIND_MINERALS)[0];
  const box = mineral && sources.container(mineral);
  if (!box) return;
  if (!mineral.mineralAmount) {
    if (!remoteMining.goRecycle(creep, creep.room)) creep.suicide();
    return;
  }
  if (!creep.pos.isEqualTo(box.pos)) return move.to(creep, box.pos, { range: 0 });
  const site = extractor(mineral);
  // Conteneur plein : la récolte tomberait au sol.
  if (site && !site.cooldown && box.store.getFreeCapacity() >= creep.getActiveBodyparts(WORK)) creep.harvest(mineral);
}

module.exports = { run, wanted };
