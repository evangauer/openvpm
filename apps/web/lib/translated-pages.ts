/** A <font> with one of Chrome's translations in it. */
const TRANSLATION = 'font[style*="vertical-align: inherit"]';

/** What Chrome doesn't translate, and what isn't text to read. */
const LEFT_ALONE =
  "head, svg, textarea, style, script, noscript, template, [contenteditable], [translate=no], .notranslate";

/**
 * Keeps the app working, and its words right, while Chrome translates the page.
 *
 * Chrome translates a page by taking out each piece of text and putting a
 * <font> with the translation in its place. React doesn't know, so:
 *
 * - When React next removes that text, or adds something in front of it, it
 *   fails and the error screen replaces the page.
 * - When the app changes the text, the old translation stays. A translation
 *   that is still on its way can also cover newer text. Either one could leave
 *   an old dose or weight on the screen.
 *
 * So React's own text goes back to where it was, but empty, next to its
 * translation. When the app changes any part of a sentence, the translations of
 * the whole sentence go, and people see a copy of each text with the new words.
 * Chrome translates the copies, and forgets about the ones that are gone.
 *
 * This waits until Chrome has taken out the first text. Until then, and with
 * any translator that works in another way, it changes nothing.
 */
export function keepTranslatedPagesWorking(): void {
  /** The app's words for React's texts that are empty, or may get old words. */
  const wordsOf = new WeakMap<Text, string>();
  /** The copies, and the React text that each one stands for. */
  const copies = new WeakMap<Node, Text>();
  let started = false;

  function showCopy(text: Text, words: string) {
    wordsOf.set(text, words);
    text.data = "";
    if (!words) return;
    const copy = document.createTextNode(words);
    copies.set(copy, text);
    // The same as text.after(copy), but taking the text out for a moment makes
    // the browser forget its old words. Otherwise a copy that CSS capitalizes
    // loses its capital.
    text.replaceWith(copy);
    copy.before(text);
  }

  function showItself(text: Text, words: string) {
    wordsOf.delete(text);
    text.data = words;
  }

  /** Shows whole sentences in the app's own words, without translations. */
  function renew(
    sentences: Set<Element>,
    show: typeof showCopy,
    rewritten?: Set<Node>,
  ) {
    // Find everything before changing anything, so the browser only has to work
    // out styles once.
    const parts = [...sentences].flatMap(partsOf);
    for (const part of parts) {
      if (copies.has(part) || isTranslation(part)) part.remove();
    }
    for (const part of parts) {
      if (!(part instanceof Text) || copies.has(part)) continue;
      const words = rewritten?.has(part) ? undefined : wordsOf.get(part);
      show(part, words ?? part.data);
    }
  }

  /** The app took this out. Leave it the way the app made it. */
  function undoIn(node: Node, rewritten: Set<Node>) {
    for (const part of everythingIn(node)) {
      if (copies.has(part) || isTranslation(part)) {
        // Chrome only forgets a copy that isn't inside anything anymore.
        part.remove();
      } else if (part instanceof Text) {
        const words = wordsOf.get(part);
        if (words && !rewritten.has(part)) part.data = words;
        wordsOf.delete(part);
      }
    }
  }

  /** The app's own texts in here that have no copy yet. */
  function newTextsIn(node: Node): Text[] {
    if (node instanceof Text) return node.data && !copies.has(node) ? [node] : [];
    if (!(node instanceof Element)) return [];
    if (node.matches(`${TRANSLATION}, ${LEFT_ALONE}`)) return [];
    return [...node.childNodes].flatMap(newTextsIn);
  }

  function update(records: MutationRecord[]) {
    const byChrome = isTranslating(records);
    started ||= byChrome;
    /** Where a sentence needs new copies. */
    const changed = new Set<Element>();
    /** What the app added, and which texts it gave new words. */
    const added = new Set<Node>();
    const rewritten = new Set<Node>();
    /** Texts whose copy Chrome took out. */
    const uncovered = new Set<Text>();

    for (const { type, target } of records) {
      if (type !== "characterData") continue;
      // React writes into a copy when that is all it finds in an element. From
      // then on, it is React's own text.
      if (copies.get(target)?.isConnected === false) copies.delete(target);
      // When Chrome gives up, it puts back the words it read, which can be old.
      if (!byChrome && !copies.has(target)) rewritten.add(target);
    }
    // Going back in time puts the texts back in the right order.
    for (const record of byChrome ? records.reverse() : records) {
      const { target } = record;
      const element = target instanceof Element ? target : target.parentElement;
      if (!element || element.closest(`${TRANSLATION}, ${LEFT_ALONE}`)) continue;
      if (rewritten.has(target)) changed.add(element);
      for (const node of record.addedNodes) {
        if (byChrome || copies.has(node) || isTranslation(node)) continue;
        added.add(node);
        changed.add(element);
      }
      for (const node of record.removedNodes) {
        if (isTranslation(node)) continue;
        const text = copies.get(node);
        if (text) {
          uncovered.add(text);
          continue;
        }
        if (byChrome) {
          putBack(node, record);
          const before = node.previousSibling;
          const isTranslated = before && isTranslation(before);
          if (node instanceof Text && isTranslated && !wordsOf.has(node)) {
            // The app didn't change these words, so the translation is right.
            wordsOf.set(node, node.data);
            node.data = "";
            continue;
          }
        } else if (!node.isConnected) {
          undoIn(node, rewritten);
        }
        changed.add(element);
      }
    }

    const sentences = sentencesAround(changed);
    if (!started) {
      // A translation that is already on its way may be of older words.
      for (const part of [...sentences].flatMap(partsOf)) {
        if (part instanceof Text) wordsOf.set(part, part.data);
      }
      return;
    }
    renew(sentences, showCopy, rewritten);
    for (const node of added) {
      if (!node.isConnected) continue;
      for (const text of newTextsIn(node)) showCopy(text, text.data);
    }

    // When part of a sentence is gone by the time its translation arrives,
    // Chrome can take out the rest and put nothing back.
    const bare = [...uncovered].filter((text) => {
      const next = text.nextSibling;
      const isShown = next && (isTranslation(next) || copies.has(next));
      return text.isConnected && !text.data && !isShown;
    });
    renew(
      sentencesAround(bare.flatMap(({ parentElement }) => parentElement ?? [])),
      showItself,
    );
  }

  const observer = new MutationObserver((records) => {
    update(records);
    // The changes made just now are not the app's, so don't look at them again.
    const added = observer.takeRecords().flatMap((record) => [...record.addedNodes]);
    const copy = added.find((node): node is Text => copies.has(node));
    // Chrome misses a whole round of changes when one of them is on an element
    // with "translate" in its class, like "hover:-translate-y-0.5". An empty
    // change in a round of its own makes it look for new text again.
    if (copy) queueMicrotask(() => copy.appendData(""));
  });
  const html = document.documentElement;
  const waitForTranslation = () => {
    if (!/\btranslated-(ltr|rtl)\b/.test(html.className)) return;
    waiting.disconnect();
    observer.observe(document, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  };
  const waiting = new MutationObserver(waitForTranslation);
  waiting.observe(html, { attributeFilter: ["class"] });
  waitForTranslation();
}

function isTranslation(node: Node): boolean {
  return node instanceof Element && node.matches(TRANSLATION);
}

/** Whether Chrome put a translation right before a text and took that text out. */
function isTranslating(records: MutationRecord[]): boolean {
  const translated = new Set<Node | null>();
  return records.some(({ addedNodes, removedNodes, nextSibling }) => {
    if ([...addedNodes].some(isTranslation)) translated.add(nextSibling);
    return [...removedNodes].some((node) => translated.has(node));
  });
}

function putBack(node: Node, record: MutationRecord) {
  const { target, previousSibling, nextSibling } = record;
  if (node.parentNode) return;
  if (nextSibling?.parentNode === target) {
    target.insertBefore(node, nextSibling);
  } else if (previousSibling?.parentNode === target) {
    target.insertBefore(node, previousSibling.nextSibling);
  } else {
    target.insertBefore(node, target.firstChild);
  }
}

/** A node, and everything inside it. */
function everythingIn(node: Node): ChildNode[] {
  return [node as ChildNode, ...[...node.childNodes].flatMap(everythingIn)];
}

/** The elements whose text Chrome translates together with these elements'. */
function sentencesAround(elements: Iterable<Element>): Set<Element> {
  const sentences = new Set<Element>();
  for (let element of elements) {
    if (!element.isConnected) continue;
    while (element.parentElement && runsInText(element)) {
      element = element.parentElement;
    }
    sentences.add(element);
  }
  return sentences;
}

/** The pieces of a sentence, including those in links or bold. */
function partsOf(sentence: Element): ChildNode[] {
  return [...sentence.childNodes].flatMap((node) => {
    if (!(node instanceof Element) || isTranslation(node)) return [node];
    return !node.matches(LEFT_ALONE) && runsInText(node) ? partsOf(node) : [];
  });
}

/** Whether an element is part of the text around it, like a link or bold. */
function runsInText(element: Element): boolean {
  return ["inline", "contents"].includes(getComputedStyle(element).display);
}
