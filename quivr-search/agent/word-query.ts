// The question as a keyword search takes it best. The engine keeps, of each document, the passage sharing the most
// distinct words with the query, so a word that says nothing ("how", "per") weighs as much there as a name does, and
// "100 Mbps" counts as two words while a document writing "100M" matches neither.

/** French and English words that shape a question without saying what it is about, without accents. */
const FILLER = new Set(
  (
    "a about an and any are as at be been by can could did do does for from give has have how i in into is it its many me much " +
    "my of on or our per please tell that the their there these this those to us was we were what when where which who why will " +
    "with would you your " +
    "au aux avec ce ces cette combien comment dans de des donne donnez du elle elles en est et il ils je la le les leur leurs ma " +
    "mes moi mon nous ou par pour pourquoi quand que quel quelle quelles quels qui quoi ses sont sur tu un une vos votre vous"
  ).split(" "),
);
const ELISION = /^(?:[cdjlmnst]|qu)['’](?=\p{L})/iu;
const EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

const SIZE = /(?<![\p{L}\p{N}.,])(\d+(?:[.,]\d+)?)[ \u00a0]?([kmgt])(b|bps|bit\/s|bits?)?(?![\p{L}\p{N}/])/giu;
/** The number, then the number and unit in one word: "100 Mbps" and "100M" both give "100 100M 100Mbps". */
function spellings(_: string, number: string, prefix: string, unit = ""): string {
  const short = number + prefix.toUpperCase();
  return unit.toLowerCase() === "b" ? `${number} ${short}B` : `${number} ${short} ${short}bps`;
}

/** The question without its filler words and with each size in its usual spellings; the question itself if nothing is left. */
export function wordQuery(question: string): string {
  const shouted = question === question.toUpperCase();
  const words = question.replace(SIZE, spellings).split(/\s+/u).flatMap((written) => {
    const word = written.replace(EDGES, "").replace(ELISION, "");
    // "IT" and "WHO" are names, unless everything is in capitals.
    const name = !shouted && word.length > 1 && word === word.toUpperCase();
    return word && (name || !FILLER.has(word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase())) ? [word] : [];
  });
  return words.join(" ") || question;
}
