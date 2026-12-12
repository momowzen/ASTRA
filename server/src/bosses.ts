export const WAR_BOSSES: string[] = [
  'Icaruthia',
  'Motti',
  'Nevaeh',
  'Lucus',
  'Bahel',
];
/* Conquest bosses are recorded in both BOSS ATTENDANCE and WAR ATTENDANCE, so
   they count toward field and war participation alike. */
export const CONQUEST_BOSSES: string[] = ['Territory War'];
export const BOSS_NAMES: string[] = [
  'Venatus',
  'Viorent',
  'Ego',
  'Clemantis',
  'Livera',
  'Araneo',
  'Undomiel',
  'Saphirus',
  'Neutro',
  'Lady Dalia',
  'General Aquleus',
  'Thymele',
  'Amentis',
  'Baron Braudmore',
  'Milavy',
  'Wannitas',
  'Metus',
  'Duplican',
  'Shuliar',
  'Ringor',
  'Roderick',
  'Gareth',
  'Titore',
  'Larba',
  'Catena',
  'Auraq',
  'Secreta',
  'Ordo',
  'Asta',
  'Supore',
  'Chaiflock',
  'Benji',
  'Libitina',
  'Rakajeth',
  'Camalia',
  'Tumier',
  'Nerucas',
  'Dumenta',
  'Pogar',
  'Territory War',
  'Icaruthia',
  'Motti',
  'Nevaeh',
  'Lucus',
  'Bahel',
];

/* Every known boss that is not a war (kransia/rift) boss counts as a field boss.
   Conquest bosses are not in WAR_BOSSES, so they count here too. */
export const FIELD_BOSSES: string[] = BOSS_NAMES.filter(
  (name) => !WAR_BOSSES.some((w) => w.toLowerCase() === name.toLowerCase()),
);

/* Default point values for war (kransia/rift) and conquest bosses, mirroring BOSS CONFIG. */
export const WAR_BOSS_POINTS: Record<string, number> = {
  Icaruthia: 1,
  Motti: 1,
  Nevaeh: 2,
  Lucus: 2,
  Bahel: 2,
  'Territory War': 1,
};