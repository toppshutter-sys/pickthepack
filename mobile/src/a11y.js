import { AccessibilityInfo, Platform } from "react-native";

const isWeb = Platform.OS === "web";

/** "7 of hearts", or "Face-down card" when we aren't allowed to see it. */
export function cardName(card) {
  const RANKS = { A: "Ace", K: "King", Q: "Queen", J: "Jack" };
  return card ? `${RANKS[card.rank] || card.rank} of ${card.suit}` : "Face-down card";
}

/** Props for one button in a "pick one of these" group. (react-native-web only presses with Space on role "button", so not "radio".) */
export function choiceProps(chosen) {
  return isWeb ? { role: "button", "aria-pressed": !!chosen } : { role: "button", "aria-selected": !!chosen };
}

// Web screen readers only read changes inside a live region that already
// exists, so it's created up front, visually hidden.
let region = null;
if (isWeb && typeof document !== "undefined") {
  region = document.createElement("div");
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.style.cssText = "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
  document.body.appendChild(region);
}
let timer = null;

/** Reads a message out to screen reader users; shows nothing on screen. */
export function announce(message) {
  if (!message) return;
  if (!isWeb) {
    AccessibilityInfo.announceForAccessibility(message);
    return;
  }
  if (!region) return;
  // Emptied first, so the same words twice in a row are still read twice.
  region.textContent = "";
  clearTimeout(timer);
  timer = setTimeout(() => {
    region.textContent = message;
  }, 60);
}

/**
 * What a sighted player sees change on the table, as separate sentences.
 * useTableAnnouncements reads out only the ones that changed.
 */
export function describeTable(roomState) {
  const { round, players, you, status, dealerIndex } = roomState;
  if (!round) return {};
  const nameOf = (i) => (i === you ? "you" : players[i] ? players[i].name : "someone");
  if (status === "awaiting-recast") {
    const who = dealerIndex === you ? "You deal" : `${nameOf(dealerIndex)} deals`;
    const ready = round.recastReady && round.recastReady[you];
    return {
      result: `${who} the ${cardName(round.faceUpCard)} and ${dealerIndex === you ? "take" : "takes"} the pot.`,
      turn: ready ? "Waiting for everyone else to recast." : "Recast your ante to carry on with the same hand.",
    };
  }
  if (round.phase === "instant-win" || status === "round-over") {
    const winners = round.phase === "instant-win" ? round.winnerIndices || [] : typeof round.winnerIndex === "number" ? [round.winnerIndex] : [];
    const names = winners.map(nameOf).join(" and ");
    return names ? { result: `${names[0].toUpperCase()}${names.slice(1)} won the hand.` } : {};
  }
  const placing = round.pendingPlacement !== null && round.pendingPlacement !== undefined;
  const actor = placing ? round.pendingPlacement : round.turnIndex;
  return {
    knock: round.lastKnock ? `${round.lastKnock.playerName} knocked the ${cardName(round.lastKnock.card)}.` : "",
    target: round.faceUpCard ? `Card to match: ${cardName(round.faceUpCard)}.` : "",
    turn: placing
      ? actor === you
        ? "Your turn: choose a card from your hand as the new target."
        : `${nameOf(actor)} is choosing a new target.`
      : actor === you
      ? "Your turn to flip the deck if nobody has a match."
      : `${nameOf(actor)} flips next if nobody has a match.`,
  };
}
