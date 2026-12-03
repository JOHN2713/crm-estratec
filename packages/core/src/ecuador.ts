/** Ecuador's 24 provinces, spelled the way Dropi Ecuador names them. */
export const EC_PROVINCES = [
  'AZUAY',
  'BOLIVAR',
  'CAÑAR',
  'CARCHI',
  'CHIMBORAZO',
  'COTOPAXI',
  'EL ORO',
  'ESMERALDAS',
  'GALAPAGOS',
  'GUAYAS',
  'IMBABURA',
  'LOJA',
  'LOS RIOS',
  'MANABI',
  'MORONA SANTIAGO',
  'NAPO',
  'ORELLANA',
  'PASTAZA',
  'PICHINCHA',
  'SANTA ELENA',
  'SANTO DOMINGO DE LOS TSACHILAS',
  'SUCUMBIOS',
  'TUNGURAHUA',
  'ZAMORA CHINCHIPE',
] as const;

export type EcProvince = (typeof EC_PROVINCES)[number];

const fold = (s: string) =>
  s
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const ALIASES: Record<string, EcProvince> = {
  'SANTO DOMINGO': 'SANTO DOMINGO DE LOS TSACHILAS',
  'STO DOMINGO': 'SANTO DOMINGO DE LOS TSACHILAS',
  TSACHILAS: 'SANTO DOMINGO DE LOS TSACHILAS',
  MORONA: 'MORONA SANTIAGO',
  ZAMORA: 'ZAMORA CHINCHIPE',
  CANAR: 'CAÑAR',
  // the most common capitals, in case the customer answers with the city
  QUITO: 'PICHINCHA',
  GUAYAQUIL: 'GUAYAS',
  CUENCA: 'AZUAY',
  AMBATO: 'TUNGURAHUA',
  PORTOVIEJO: 'MANABI',
  MANTA: 'MANABI',
  MACHALA: 'EL ORO',
  RIOBAMBA: 'CHIMBORAZO',
  IBARRA: 'IMBABURA',
  LATACUNGA: 'COTOPAXI',
  BABAHOYO: 'LOS RIOS',
  QUEVEDO: 'LOS RIOS',
};

/** Maps free text ("Pichincha", "santo domingo", "Quito") to the canonical province, or null. */
export function normalizeProvince(input: string | null | undefined): EcProvince | null {
  if (!input) return null;
  const f = fold(input);
  const exact = EC_PROVINCES.find((p) => fold(p) === f);
  if (exact) return exact;
  if (ALIASES[f]) return ALIASES[f];
  const partial = EC_PROVINCES.find((p) => f.includes(fold(p)));
  return partial ?? null;
}
