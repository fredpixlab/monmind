// ---------------------------------------------------------------
// La base de données LOCALE de MonMind (IndexedDB, via Dexie).
// Chaque appareil garde ici sa copie complète des cartes.
// Le moteur de sync (drive.js) échange ces cartes avec Google Drive.
// ---------------------------------------------------------------
import Dexie from 'dexie'

export const db = new Dexie('monmind')

// v1 : schéma initial (cartes locales)
db.version(1).stores({
  cartes: 'id, type, creeLe, modifieLe'
})

// v2 : ajoute la synchronisation
//   supprime  : 0/1 — « pierre tombale » pour propager les suppressions
//   reglages  : petite table clé/valeur (dossiers Drive, dernière sync…)
db.version(2).stores({
  cartes: 'id, type, creeLe, modifieLe, supprime',
  reglages: 'cle'
})

export function nouvelId() {
  return crypto.randomUUID()
}

// --- Cartes ---------------------------------------------------

export async function ajouterCarte(carte) {
  const maintenant = Date.now()
  const complete = {
    id: nouvelId(),
    tags: [],
    espaces: [],   // identifiants des espaces où la carte est épinglée
    supprime: 0,
    creeLe: maintenant,
    modifieLe: maintenant,
    ...carte
  }
  await db.cartes.add(complete)
  return complete
}

// --- Espaces (« Spaces ») -------------------------------------
// Un espace est simplement une carte de type 'espace'. Il profite donc
// du même moteur de synchronisation que les autres cartes (aucun code de
// sync en plus). Son « titre » est le nom de l'espace. Les cartes de
// contenu mémorisent les espaces où elles sont épinglées dans `espaces`.

export async function creerEspace(nom) {
  return ajouterCarte({ type: 'espace', titre: nom.trim() })
}

// --- Spaces « intelligents » (liste par tag, façon mymind) ----
// Un espace peut porter un champ `tag` : son contenu est alors DYNAMIQUE
// (toutes les cartes qui ont ce tag), au lieu d'un épinglage manuel.

// Normalise un tag pour comparer sans se soucier de la casse ni de la
// ponctuation : « B/A » == « b/a » == « ba », « Good vibes » == « good-vibes ».
export function normTag(t) {
  return (t || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// Alias d'appartenance PAR ESPACE (titre → tags supplémentaires, séparés par
// virgule). Les cartes sont auto-taggées en anglais « long » (« productivity »,
// « learning »…) alors que certains espaces mymind ont un nom court/FR
// (« Prod », « Learn »…) → on rattache ici les synonymes courants. Fusionné AU
// RUNTIME avec `espace.tag` (voir `ciblesEspace`) → modifiable ici SANS migrer
// les espaces déjà en Drive. Étendre librement (une ligne par espace).
export const ALIAS_MEMBRE = {
  'Prod': 'productivity',
  'Learn': 'learning',
}

// Tous les tags-cibles d'un espace « intelligent » : son propre `tag`
// (posé au semis) UNION les alias runtime ci-dessus, le tout normalisé.
// Un espace créé à la main n'a pas de `tag` : son TITRE en tient lieu (même
// convention que mymind, « le nom de l'espace EST le tag ») → l'espace
// « Cartoon » regroupe toutes les cartes taggées cartoon, pas seulement les
// cartes épinglées. Singulier/pluriel confondus (cartoon == cartoons).
export function ciblesEspace(espace) {
  if (!espace) return []
  const brut = [espace.tag || espace.titre || '', ALIAS_MEMBRE[espace.titre] || ''].join(',')
  const cibles = brut.split(',').map(normTag).filter(Boolean)
  return [...new Set(cibles.flatMap(c => c.endsWith('s') ? [c, c.slice(0, -1)] : [c, c + 's']))]
}

// Une carte est-elle membre de cet espace ? Par tag (un des cibles/alias) OU
// par épinglage manuel (`espaces`). Sert au panneau de détail ET à la liste.
export function estMembreEspace(espace, carte) {
  if (!espace || !carte) return false
  if ((carte.espaces || []).includes(espace.id)) return true
  const cibles = ciblesEspace(espace)
  return cibles.length > 0 && (carte.tags || []).some(t => cibles.includes(normTag(t)))
}

// Les membres d'un espace : par tag s'il est « intelligent » (tag + alias),
// sinon par épinglage manuel (`espaces`). Union des deux → l'épinglage manuel
// fonctionne aussi sur les spaces par tag.
export function membresEspace(espace, cartes) {
  if (!espace) return []
  return cartes.filter(c => estMembreEspace(espace, c))
}

// Les 22 spaces de mymind à recréer (le titre affiché EST le tag).
export const SPACES_MYMIND = [
  'IA', 'Fitness', 'Recipe', 'Tools', 'Madmen', 'Ads', 'Learn', 'B/A',
  'Good vibes', 'Health', 'Web', 'Meme', 'Portrait', 'Prod', 'Movies',
  'Ecology', 'Architecture', 'Vision', 'Travel', 'Youth', 'Quote', 'History'
]

// Id DÉTERMINISTE dérivé du NOM (pas du tag) → reste stable même si on
// ajuste un alias plus tard, et évite les doublons entre appareils.
function idEspaceTag(nom) {
  return 'esp-tag-' + normTag(nom)
}

// Certains spaces mymind ont un nom FR/abrégé alors que les cartes sont
// auto-taggées en anglais → alias explicite (plusieurs séparés par virgule).
const ALIAS_TAG = { 'IA': 'ai,ia' }

// Préfixe des ids d'espaces issus du semis mymind (`idEspaceTag`).
const PREFIXE_ESPACE_TAG = 'esp-tag-'

// ⚠️ N'EST PLUS APPELÉE AU DÉMARRAGE. Un coffre neuf (celui d'une autre
// personne de la famille) doit être VIDE : ses espaces à elle viendront de son
// propre Drive ou de ses créations. Les 22 spaces mymind sont l'historique de
// Fred : ils vivent déjà dans SON Drive et redescendent par synchro sur
// n'importe quel appareil. La fonction est gardée comme outil de secours
// (ré-amorçage manuel depuis une console) — voir `nettoyerSemisSpaces`.
//
// Crée (une fois) les spaces-tags manquants. Id déterministe → aucun doublon
// même si deux appareils sèment avant de se synchroniser (le même id fusionne
// proprement via last-write-wins). Le drapeau `spacesMymindSemes` évite de
// ressusciter un space que Fred aurait effacé.
export async function semerSpacesMymind() {
  if (await getReglage('spacesMymindSemes', false)) return 0
  let n = 0
  for (const nom of SPACES_MYMIND) {
    const id = idEspaceTag(nom)
    const tag = ALIAS_TAG[nom] || nom.trim().toLowerCase()
    if (!(await db.cartes.get(id))) {
      const maintenant = Date.now()
      await db.cartes.put({
        id, type: 'espace', titre: nom, tag,
        tags: [], espaces: [], supprime: 0,
        creeLe: maintenant, modifieLe: maintenant
      })
      n++
    }
  }
  await setReglage('spacesMymindSemes', true)
  return n
}

// Rattrapage (une fois par navigateur) des coffres qui ont reçu le semis
// automatique avant qu'on le retire. On efface les 22 espaces mymind
// UNIQUEMENT si le coffre ne contient AUCUNE carte de contenu : c'est alors un
// coffre neuf (celui d'une autre personne, ou un navigateur pas encore
// synchronisé), et ces espaces ne sont que du décor hérité de Fred.
//
// ⚠️ SUPPRESSION DURE ET PUREMENT LOCALE (`db.cartes.delete`), surtout PAS
// `supprimerCarte` : celle-ci pose une pierre tombale qui se propagerait au
// Drive et effacerait les vrais espaces de Fred sur tous ses appareils. Ici on
// se contente d'oublier localement ; si les espaces existent dans le Drive de
// la personne, la synchro les redescend juste après.
export async function nettoyerSemisSpaces() {
  if (await getReglage('semisSpacesNettoye', false)) return 0
  const contenu = await db.cartes.filter(c => c.type !== 'espace').count()
  let n = 0
  if (contenu === 0) {
    const semes = await db.cartes
      .filter(c => c.type === 'espace' && String(c.id).startsWith(PREFIXE_ESPACE_TAG))
      .toArray()
    if (semes.length) {
      await db.cartes.bulkDelete(semes.map(c => c.id))
      n = semes.length
    }
  }
  await setReglage('semisSpacesNettoye', true)
  return n
}

export async function renommerEspace(id, nom) {
  await majCarte(id, { titre: nom.trim() })
}

export async function supprimerEspace(id) {
  await supprimerCarte(id) // suppression douce → se propage aux autres appareils
}

// Épingle ou retire une carte d'un espace.
export async function basculerEpingle(carte, espaceId, epingler) {
  const actuels = carte.espaces || []
  const maj = epingler
    ? (actuels.includes(espaceId) ? actuels : [...actuels, espaceId])
    : actuels.filter(e => e !== espaceId)
  await majCarte(carte.id, { espaces: maj })
  return maj
}

// Suppression « douce » : on garde la carte mais on la marque supprimée
// et on met à jour sa date, pour que l'effacement se propage aux autres
// appareils via Drive. Le vrai effacement des fichiers Drive est fait
// par le moteur de sync.
export async function supprimerCarte(id) {
  const t = Date.now()
  await db.cartes.update(id, { supprime: 1, supprimeLe: t, modifieLe: t })
}

// Durée de rétention en corbeille avant effacement définitif.
export const DUREE_CORBEILLE = 30 * 24 * 60 * 60 * 1000 // 30 jours

// Restaure une carte de la corbeille (annulation / bouton « Restaurer »).
export async function restaurerCarte(id) {
  await db.cartes.update(id, { supprime: 0, supprimeLe: 0, modifieLe: Date.now() })
}

// Une carte est « échue » quand elle est en corbeille depuis plus de 30 jours
// → le moteur de sync l'efface alors pour de bon (fichiers Drive + tombstone).
export function estEchu(carte) {
  return !!(carte && carte.supprime && carte.supprimeLe &&
    (Date.now() - carte.supprimeLe >= DUREE_CORBEILLE))
}

// Modifie une carte (tags, note, titre…) et met à jour sa date pour que
// le changement se synchronise sur les autres appareils.
export async function majCarte(id, changements) {
  await db.cartes.update(id, { ...changements, modifieLe: Date.now() })
}

// Insère/met à jour une carte reçue depuis Drive (sans toucher aux dates).
export async function upsertDepuisDrive(carte) {
  await db.cartes.put(carte)
}

export async function getCarte(id) {
  return db.cartes.get(id)
}

// Enregistre une carte importée (upsert par id, idempotent).
export async function mettreCarteImportee(carte) {
  await db.cartes.put(carte)
}

// Toutes les cartes visibles (non supprimées), les plus récentes d'abord.
export async function cartesVisibles() {
  const toutes = await db.cartes.orderBy('creeLe').reverse().toArray()
  return toutes.filter(c => !c.supprime)
}

// --- Réglages (clé/valeur) -----------------------------------

export async function getReglage(cle, defaut = null) {
  const r = await db.reglages.get(cle)
  return r ? r.valeur : defaut
}

export async function setReglage(cle, valeur) {
  await db.reglages.put({ cle, valeur })
}

// --- Utilitaires ---------------------------------------------

const REGEX_URL = /^https?:\/\/\S+$/i
export function estUneUrl(texte) {
  return REGEX_URL.test(texte.trim())
}
