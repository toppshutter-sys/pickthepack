import React, { useState, useEffect, useRef } from "react";
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, Animated, Easing } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { useAudioPlayer } from "expo-audio";
import Hand from "../components/Hand";
import Card from "../components/Card";
import GradientButton from "../components/GradientButton";
import GlassPanel from "../components/GlassPanel";
import InviteButton from "../components/InviteButton";
import RoundHistoryPanel from "../components/RoundHistoryPanel";
import ActivityLogPanel from "../components/ActivityLogPanel";
import SettleUpPanel from "../components/SettleUpPanel";
import WinnerPayCard from "../components/WinnerPayCard";
import { loadPaymentHandle, savePaymentHandle } from "../paymentHandle";
import { emitWithAck } from "../socket";
import { useSoundEnabled } from "../useSoundEnabled";
import { isPushSupported, getExistingSubscription, subscribeToPush, unsubscribeFromPush } from "../pushNotifications";
import { centeredContent, useScale } from "../responsive";
import { confirmAsync, notify } from "../confirm";
import { showToast } from "../toast";
import { shareInvite } from "../inviteLink";
import { colors, gradients, radius } from "../theme";

// Pads out small pill/text touch targets (Leave room, Sound/Notify
// toggles) to the ~44x44pt minimum recommended for touch, without
// inflating their compact visual size — the tap area grows, the pill
// doesn't.
const TOUCH_PAD = { top: 12, bottom: 12, left: 12, right: 12 };

// Restarts a short sound effect from the beginning and plays it — wrapped
// defensively, same spirit as GradientButton's own
// Haptics.impactAsync(...).catch(() => {}): a blocked/failed playback
// (autoplay policy, a not-yet-loaded player, etc.) should never interrupt
// gameplay.
async function playSoundSafely(player, soundEnabledRef) {
  if (!soundEnabledRef.current) return;
  try {
    await player.seekTo(0);
    player.play();
  } catch {
    // ignore — sound is a nice-to-have, not load-bearing
  }
}

function isFlipTurn(round, isInstantWin, isRoundOver, playerIndex) {
  const placementPending =
    round.pendingPlacement !== null && round.pendingPlacement !== undefined;
  return !isInstantWin && !isRoundOver && !placementPending && round.turnIndex === playerIndex;
}

// Seats opponents along the top arc of an oval table (you sit at the
// bottom, implicitly, via the "Your hand" block below the table surface).
// Horizontal position is a plain even spread by seat index — simple and
// predictable. Vertical position is a shallow "dome": highest (smallest
// top%) at dead center, easing down toward TOP_SIDE at the outer seats —
// capped there deliberately (an ellipse's sin() would let outer seats sink
// toward the container's vertical center regardless of how shallow the
// curve is meant to be, which let them dip down into the felt table below
// once the horizontal spread widened for more opponents).
function seatPosition(seatIndex, seatCount) {
  const t = seatCount === 1 ? 0.5 : seatIndex / (seatCount - 1);
  // Fewer opponents sit closer together and higher up — spread wide/low
  // only kicks in once there are enough seats that they'd otherwise
  // collide. Without this, exactly 2 opponents end up stuck flush in the
  // far corners with a big empty gap between them, barely reading as an
  // arc at all.
  const LEFT_MARGIN = seatCount <= 2 ? 28 : seatCount === 3 ? 18 : 10; // %
  const TOP_SIDE = seatCount <= 2 ? 14 : seatCount === 3 ? 20 : 28; // % — hard ceiling, however wide the spread gets
  const TOP_CENTER = 4; // %
  const left = seatCount === 1 ? 50 : LEFT_MARGIN + (100 - 2 * LEFT_MARGIN) * t;
  const top = TOP_CENTER + (TOP_SIDE - TOP_CENTER) * Math.pow(Math.abs(2 * t - 1), 1.4);
  return {
    left: `${left}%`,
    top: `${top}%`,
  };
}

const CATEGORY_LABEL = {
  royal: "Royal Sequence (K-Q-J)",
  ace23: "Ace-2-3 Sequence",
  sequential: "Sequence",
  flush: "Same-Suit (Flush)",
  dealerCard: "Dealer's Card (J or 6)",
};

// Running net position for one table, for the length of one game night —
// startingBalance (the table's initial bankroll, from the server — see
// STARTING_BALANCE in rooms.js) plus how much a player has won, minus how
// much they've anted in. No account or profile is involved; this resets
// whenever the table itself resets.
function netFor(p, startingBalance) {
  return (startingBalance || 0) + (p && p.totalWon ? p.totalWon : 0) - (p && p.totalContributed ? p.totalContributed : 0);
}

// Rounds to the nearest cent and drops a trailing ".00" — split pots divide
// evenly by however many winners tied, which isn't always a whole dollar.
function formatMoney(n) {
  const rounded = Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

// Shared by formatNet and formatDelta below — null for zero, since the two
// callers want different things there ("$0" vs nothing shown at all).
function formatSigned(n) {
  if (n > 0) return `+$${formatMoney(n)}`;
  if (n < 0) return `-$${formatMoney(Math.abs(n))}`;
  return null;
}

function formatNet(n) {
  return formatSigned(n) || "$0";
}

function formatDelta(n) {
  return formatSigned(n);
}

function netPillBorderColor(n) {
  if (n > 0) return "rgba(92,214,138,0.45)";
  if (n < 0) return "rgba(255,145,132,0.4)";
  return colors.aquaDim;
}

function netTextStyle(n) {
  if (n > 0) return styles.netTextPositive;
  if (n < 0) return styles.netTextNegative;
  return styles.netTextZero;
}

/**
 * The small pill shown next to a player's name — their running net for this
 * table, plus (when `delta` is given, non-zero) what just happened THIS
 * round specifically. The running net alone only shows the cumulative
 * total, which buries a single round's result inside everything before
 * it — the delta makes "I just won $20" / "I just lost $5" visible on its
 * own, right when it happens, not just folded into a bigger number.
 */
function NetPill({ player, size = "small", delta, startingBalance }) {
  const n = netFor(player, startingBalance);
  const showDelta = typeof delta === "number" && delta !== 0;
  return (
    <GlassPanel
      style={[styles.netPill, size === "large" && styles.netPillLarge, size === "tiny" && styles.netPillTiny]}
      radius={999}
      borderColor={netPillBorderColor(n)}
    >
      <Text
        style={[styles.netPillText, size === "large" && styles.netPillTextLarge, size === "tiny" && styles.netPillTextTiny, netTextStyle(n)]}
        numberOfLines={1}
      >
        {size === "tiny" ? formatNet(n) : `Net ${formatNet(n)}`}
      </Text>
      {showDelta && (
        <Text
          style={[
            styles.netDeltaText,
            size === "large" && styles.netDeltaTextLarge,
            delta > 0 ? styles.netTextPositive : styles.netTextNegative,
          ]}
          numberOfLines={1}
        >
          {size === "tiny" ? formatDelta(delta) : `${formatDelta(delta)} this round`}
        </Text>
      )}
    </GlassPanel>
  );
}

/**
 * A plain "🔊 Sound" text link read the same regardless of state — the
 * emoji swap alone was too subtle to register as an actual on/off control
 * at a glance. This borrows NetPill's exact pill-plus-colored-border
 * treatment (same green/red tones) so on vs. off reads immediately, the
 * same way a positive vs. negative net already does elsewhere on this
 * screen, rather than inventing a new indicator style.
 */
function SoundToggle({ enabled, onToggle }) {
  return (
    <TouchableOpacity onPress={onToggle} activeOpacity={0.7} hitSlop={TOUCH_PAD}>
      <GlassPanel
        style={styles.soundToggle}
        radius={999}
        borderColor={enabled ? "rgba(92,214,138,0.45)" : "rgba(255,145,132,0.4)"}
      >
        <Text style={[styles.soundToggleText, enabled ? styles.netTextPositive : styles.netTextNegative]}>
          {enabled ? "🔊 Sound On" : "🔇 Sound Off"}
        </Text>
      </GlassPanel>
    </TouchableOpacity>
  );
}

/**
 * Same pill treatment as SoundToggle, for the opt-in "tell me when it's my
 * turn" push notification — only rendered at all when the browser can
 * actually offer push (see isPushSupported in pushNotifications.js), so
 * there's nothing to show on native builds or unsupported browsers rather
 * than a toggle that would just fail the moment it's tapped.
 */
function PushToggle({ enabled, busy, onToggle }) {
  if (!isPushSupported()) return null;
  return (
    <TouchableOpacity onPress={onToggle} activeOpacity={0.7} disabled={busy} hitSlop={TOUCH_PAD}>
      <GlassPanel
        style={styles.soundToggle}
        radius={999}
        borderColor={enabled ? "rgba(92,214,138,0.45)" : colors.aquaDim}
      >
        <Text style={[styles.soundToggleText, enabled ? styles.netTextPositive : styles.netTextZero]}>
          {busy ? "🔔 …" : enabled ? "🔔 Notify On" : "🔕 Notify Off"}
        </Text>
      </GlassPanel>
    </TouchableOpacity>
  );
}

export default function GameScreen({ socket, roomState, code, onLeaveRoom }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [linkCopied, setLinkCopied] = useState(false);
  // Matching is a free-for-all, not turn-based: you tap the target card
  // first to say "I want to try matching this", THEN tap the card in your
  // own hand that you believe matches. Two steps instead of one tap,
  // because a single tap on your own card (with no target selected first)
  // reads ambiguously — this makes the "I'm claiming this match" gesture
  // explicit, and lets you cancel by tapping the target again.
  const [selectingMatch, setSelectingMatch] = useState(false);
  // Drives the deck's cooldown countdown — ticks while a round is live so
  // every player's screen (not just the flipper's) shows the same "wait a
  // second" state, derived from the server's synchronized flipAvailableAt.
  const [now, setNow] = useState(Date.now());

  const { round, players, you, potAmount, packAmount } = roomState;
  const scale = useScale();

  // Re-sends this device's remembered Penny Pinch handle when entering a
  // room, so it's already on the settle-up list for anyone who ends up
  // owing this player — without them having to retype it every night.
  const handleSyncedRef = useRef(false);
  useEffect(() => {
    if (handleSyncedRef.current) return;
    handleSyncedRef.current = true;
    loadPaymentHandle().then((saved) => {
      const current = players[you] && players[you].paymentHandle;
      if (saved && !current) {
        emitWithAck(socket, "set-payment-handle", { code, handle: saved }).catch(() => {});
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Per-round win/loss for one player, computed fresh from whatever just
  // resolved the round — the latest history entry for an instant or
  // matched-out win, round.wonAmount for a dealer's-card win — rather than
  // tracked via before/after snapshots. potAmount itself is already reset
  // to 0 server-side by the time the client ever renders a round-over or
  // awaiting-recast state, so this is the only reliable source left. Null
  // outside those states, or for a player who wasn't actually dealt into
  // this particular round (e.g. disconnected before ante was collected).
  function roundDeltaFor(playerIdx) {
    const player = players[playerIdx];
    // joinRoom allows joining right as a round ends (round-over), but it
    // never extends round.hands to fit the new seat — their index is
    // genuinely out of bounds until the next deal resizes it. That's the
    // signal a player was actually dealt into the round that just
    // resolved, vs. one who joined afterward and never anted a cent into
    // it — without this check, a newcomer would see a fabricated "-$X
    // this round" loss for a round they never played.
    if (!player || !round || round.hands[playerIdx] === undefined) return null;
    if (roomState.status === "awaiting-recast") {
      if (round.wonAmount === undefined || round.wonAmount === null) return null;
      if (playerIdx === roomState.dealerIndex) return round.wonAmount;
      return player.connected ? -packAmount : null;
    }
    if (roomState.status === "round-over" && roomState.history && roomState.history.length > 0) {
      const entry = roomState.history[roomState.history.length - 1];
      if (entry.winners.includes(player.name)) return entry.potAmount / entry.winners.length;
      return player.connected ? -packAmount : null;
    }
    return null;
  }

  // At round-over, a player who won by matching their whole hand away has
  // an EMPTY hand by definition — nothing left there to show as "the
  // winning cards." Falls back to their tracked matchedCards (every card
  // they successfully knocked this round, oldest first) instead, so their
  // seat still shows what actually won it rather than sitting blank. Left
  // untouched for an instant win (their hand IS the winning combination,
  // already visible as-is) and for anyone still holding cards.
  function displayHandFor(playerIdx) {
    const hand = (round && round.hands[playerIdx]) || [];
    if (hand.length === 0 && isRoundOver && round && round.matchedCards && winnerSet.has(playerIdx)) {
      return round.matchedCards[playerIdx] || [];
    }
    return hand;
  }

  // Also ticks during awaiting-recast/round-over, not just round-active —
  // the skip-stuck-player countdown (see PlayerRow's Skip control) needs to
  // count down live in those states too, not just the flip/knock cooldowns
  // that only ever apply mid-round.
  const needsCooldownTicker = roomState.status === "round-active" || roomState.status === "awaiting-recast" || roomState.status === "round-over";
  useEffect(() => {
    if (!needsCooldownTicker) return;
    const id = setInterval(() => setNow(Date.now()), 150);
    return () => clearInterval(id);
  }, [needsCooldownTicker]);

  // Reset the selection whenever the target card changes for any reason —
  // your own successful action, someone else racing you to it, or a flip —
  // so the UI never shows a stale "selected" state.
  useEffect(() => {
    setSelectingMatch(false);
  }, [round && round.faceUpCard && round.faceUpCard.id, round && round.phase, roomState.status]);

  // A quick scale "bump" every time the pot actually changes (a fresh ante,
  // a payout) so the number feels alive instead of just silently updating.
  const potBump = useRef(new Animated.Value(1)).current;
  const lastPotAmount = useRef(potAmount);
  useEffect(() => {
    if (lastPotAmount.current !== potAmount) {
      potBump.setValue(1);
      Animated.sequence([
        Animated.timing(potBump, { toValue: 1.18, duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.spring(potBump, { toValue: 1, useNativeDriver: true, speed: 20, bounciness: 10 }),
      ]).start();
    }
    lastPotAmount.current = potAmount;
  }, [potAmount]);

  // Sound effects — preloaded once via useAudioPlayer (auto-disposed on
  // unmount) rather than re-instantiated on every render. Kept subtle:
  // this is a casual card game, not an arcade.
  const flipSound = useAudioPlayer(require("../../assets/sounds/flipcard.mp3"));
  const knockSound = useAudioPlayer(require("../../assets/sounds/placing-playing-card.mp3"));
  const winSound = useAudioPlayer(require("../../assets/sounds/win.m4a"));
  const startSound = useAudioPlayer(require("../../assets/sounds/start.m4a"));
  useEffect(() => {
    flipSound.volume = 0.25;
    knockSound.volume = 0.3;
    winSound.volume = 0.35;
    startSound.volume = 0.3;
  }, [flipSound, knockSound, winSound, startSound]);
  const [soundEnabled, setSoundEnabled, soundEnabledRef] = useSoundEnabled();

  // "It's your turn" push notifications — opt-in per room (player objects,
  // and so their registered subscription, are recreated fresh each time
  // someone joins a room; there's no session that carries this across
  // rooms on its own). On mount, if the browser already has a granted
  // subscription from an earlier visit, silently re-register it with THIS
  // room's server rather than just assuming it still applies here.
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    getExistingSubscription().then((subscription) => {
      if (cancelled || !subscription) return;
      socket.emit("register-push-subscription", { code, subscription: subscription.toJSON() }, (res) => {
        if (!cancelled && res && res.ok !== false) setPushEnabled(true);
      });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function togglePush() {
    if (pushBusy) return;
    setPushBusy(true);
    try {
      if (pushEnabled) {
        await unsubscribeFromPush(socket, code);
        setPushEnabled(false);
      } else {
        await subscribeToPush(socket, code);
        setPushEnabled(true);
      }
    } catch (e) {
      notify("Couldn't turn on notifications", e.message || "Something went wrong.");
    } finally {
      setPushBusy(false);
    }
  }

  // Card flip — only for a card actually drawn FROM THE DECK (a manual
  // flip, or a knock's own "1 card left" auto-refill), not a placed
  // target (chosen from the knocker's own hand, which never touches the
  // deck). round.deckCount dropping is what tells the two apart — a
  // placement leaves it unchanged. Tracked via a ref, reset whenever
  // we're not in an active round, so the opening target of a fresh deal
  // never fires this (it's a deal, not a flip) and neither does switching
  // away from round-active and back.
  const flipTrackRef = useRef({ faceUpId: null, deckCount: null });
  useEffect(() => {
    if (roomState.status !== "round-active" || !round) {
      flipTrackRef.current = { faceUpId: null, deckCount: null };
      return;
    }
    const faceUpId = round.faceUpCard ? round.faceUpCard.id : null;
    const { faceUpId: prevFaceUpId, deckCount: prevDeckCount } = flipTrackRef.current;
    if (
      prevFaceUpId !== null &&
      faceUpId !== null &&
      faceUpId !== prevFaceUpId &&
      prevDeckCount !== null &&
      round.deckCount < prevDeckCount
    ) {
      playSoundSafely(flipSound, soundEnabledRef);
    }
    flipTrackRef.current = { faceUpId, deckCount: round.deckCount };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomState.status, round && round.faceUpCard && round.faceUpCard.id, round && round.deckCount]);

  // Knock — any successful match, by any player. round.lastKnock changing
  // to a genuinely new card is the signal; the server resets it to null at
  // the start of every round (see rooms.js), so a stale reference from a
  // previous round is never mistaken for a fresh knock even though card
  // ids (rank+suit only) recycle every deal.
  const lastKnockCardIdRef = useRef(round && round.lastKnock ? round.lastKnock.card.id : null);
  // A quick green ring around the target card the instant it's knocked away
  // — this game's equivalent of an "impact" moment, since nothing's
  // actually taking damage. One-shot, not a loop: snaps to full brightness,
  // holds briefly so it actually registers, then fades.
  const knockFlash = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const cardId = round && round.lastKnock ? round.lastKnock.card.id : null;
    if (cardId !== null && cardId !== lastKnockCardIdRef.current) {
      playSoundSafely(knockSound, soundEnabledRef);
      knockFlash.setValue(1);
      Animated.timing(knockFlash, { toValue: 0, duration: 350, delay: 150, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
    }
    lastKnockCardIdRef.current = cardId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round && round.lastKnock && round.lastKnock.card.id]);

  // Win — the moment a winner is first decided, covering both an instant
  // win (dealt) and matching a whole hand out. Keyed off roomState.history
  // growing (each entry there is one resolved round — see rooms.js) rather
  // than a hasWinner boolean transitioning false-to-true: an instant win is
  // resolved by the server in one synchronous step, so the client NEVER
  // sees an intermediate "no winner yet" render for it — two instant wins
  // in a row would leave a boolean permanently stuck at "true", and the
  // second win's own false-to-true transition would simply never happen.
  // history.length strictly increases by exactly one per genuine win no
  // matter how it happened, so this catches every one of them correctly.
  const historyLength = roomState.history ? roomState.history.length : 0;
  // Deliberately seeded at 0, NOT the mount-time length: an instant win
  // resolves before GameScreen ever renders a live round-active state, so
  // if the very first round anyone plays happens to BE an instant win,
  // mounting with the mount-time length would treat that genuinely new win
  // as "already happened" and never sound it — a common, not-edge case.
  // The tradeoff is a reconnect into a table with existing history plays
  // one sound it technically shouldn't; a stray "ding" on the rare
  // reconnect is a much smaller cost than silently missing every table's
  // first-round win.
  const lastHistoryLengthRef = useRef(0);
  useEffect(() => {
    if (historyLength > lastHistoryLengthRef.current) {
      playSoundSafely(winSound, soundEnabledRef);
    }
    lastHistoryLengthRef.current = historyLength;
  }, [historyLength]);

  // Round start — fires once per actual deal. This component stays mounted
  // across a whole game session (round-active <-> round-over cycles without
  // ever returning to the lobby), so "a new round started" means status
  // transitioning INTO round-active from anything else, not just mounting.
  // Same reconnect tradeoff as the other trackers above: joining mid-round
  // plays one sound it technically shouldn't, which is far cheaper than
  // ever missing a real start.
  const roundStartedRef = useRef(false);
  useEffect(() => {
    const isLive = roomState.status === "round-active";
    if (isLive && !roundStartedRef.current) {
      playSoundSafely(startSound, soundEnabledRef);
    }
    roundStartedRef.current = isLive;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomState.status]);

  async function setPaymentHandle(handle) {
    const ok = await act("set-payment-handle", { handle });
    if (ok) {
      savePaymentHandle(handle);
      showToast("Penny Pinch handle saved", { type: "success" });
    }
    return ok;
  }

  function markSettlement(index, kind) {
    return act("mark-settlement", { index, kind });
  }

  const settleUpPanel = (
    <SettleUpPanel
      players={players}
      you={you}
      settlement={roomState.settlement}
      busy={busy}
      onSetHandle={setPaymentHandle}
      onMark={markSettlement}
    />
  );

  // Floats above everything between hands with the winner's Penny Pinch
  // (see WinnerPayCard). Only between hands: the settle-up list carries on
  // through a recast into play, and the card shouldn't cover the table then.
  const payOverlay =
    roomState.status === "round-over" || roomState.status === "awaiting-recast" ? (
      <WinnerPayCard players={players} you={you} settlement={roomState.settlement} busy={busy} onMark={markSettlement} />
    ) : null;

  async function act(event, payload) {
    setError("");
    setBusy(true);
    try {
      await emitWithAck(socket, event, { code, ...payload });
      return true;
    } catch (e) {
      setError(e.message);
      // Every real-time action (a tap, a skip, dealing, marking a payment)
      // funnels through here, so one toast call covers all of them — the
      // inline error text above stays too, for whoever already has it in
      // view, but a rejected action easy to miss otherwise (the game
      // screen is busy) now also gets a harder-to-miss, self-dismissing
      // notice.
      showToast(e.message, { type: "error" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function tapDeck() {
    const ok = await act("tap-deck");
    if (ok) setSelectingMatch(false);
  }

  // Forces whoever's currently blocking progress (a stuck flip-turn,
  // placement, recast, or ante-up) to act on their own behalf — see
  // rooms.js's skipStuckPlayer. Available to anyone once the room's been
  // quiet long enough (round.skipAvailableAt); the server is the actual
  // authority on both the grace period and who's genuinely stuck, so a
  // premature or wrong tap just surfaces that as an ordinary error.
  async function skipStuckPlayer(targetIndex) {
    await act("skip-stuck-player", { targetIndex });
  }

  function tapTargetCard() {
    if (!round || round.phase !== "matching" || roomState.status === "round-over" || !round.faceUpCard) return;
    setSelectingMatch((prev) => !prev);
  }

  async function tapCard(card) {
    if (!card || !selectingMatch) return;
    const targetCardId = round.faceUpCard ? round.faceUpCard.id : null;
    const ok = await act("tap-card", { cardId: card.id, targetCardId });
    if (ok) setSelectingMatch(false);
    // On a rejected guess, stay in selecting mode so they can try another card.
  }

  // After you knock a card in and have 2+ cards left, there's no deck draw —
  // you choose one of your OWN remaining cards to place face-up as the next
  // target for everyone else to try to match.
  async function placeCard(card) {
    if (!card) return;
    await act("place-target", { cardId: card.id });
  }

  async function leaveRoom() {
    setError("");
    setBusy(true);
    try {
      await emitWithAck(socket, "leave-room", { code });
      onLeaveRoom();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  // Mid-round, the server can't cleanly drop a seat — every player's hand,
  // the pot, and turn order are indexed by seat position. Instead this
  // disconnects the socket (same as the app crashing or losing signal,
  // which the server already tolerates via markDisconnected) and returns
  // to the home screen locally; the ante already in the pot stays there.
  function forfeitAndLeave() {
    socket.disconnect();
    onLeaveRoom();
  }

  async function handleLeave() {
    const midRound = roomState.status === "round-active" || roomState.status === "awaiting-recast";
    const confirmed = await confirmAsync(
      "Leave room?",
      midRound
        ? "You'll forfeit this hand — your ante stays in the pot — and your seat will show as disconnected."
        : "You'll give up your seat.",
      "Leave"
    );
    if (!confirmed) return;
    if (midRound) forfeitAndLeave();
    else leaveRoom();
  }

  function handleShare() {
    setLinkCopied(false);
    shareInvite(code, {
      onCopied: () => {
        setLinkCopied(true);
        setTimeout(() => setLinkCopied(false), 3000);
      },
    });
  }

  if (!round) {
    return (
      <View style={styles.container}>
        <Text style={styles.info}>Waiting for the next round…</Text>
      </View>
    );
  }

  // A dealer's-card (J/6) win pauses here instead of ending the round —
  // same dealt hands, no re-deal — until everyone's recast their bet.
  if (roomState.status === "awaiting-recast") {
    const iHaveRecast = round.recastReady && round.recastReady[you];
    return (
      <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.headerRow}>
          <Text style={styles.potText}>Pot: $0</Text>
          <GlassPanel style={styles.packBadge} radius={999}>
            <Text style={styles.packText}>Pack {packAmount}</Text>
          </GlassPanel>
        </View>

        <View style={[styles.topLinksRow, styles.leaveTopButton]}>
          <TouchableOpacity onPress={handleLeave} disabled={busy} activeOpacity={0.7} hitSlop={TOUCH_PAD}>
            <Text style={styles.leaveText}>Leave room</Text>
          </TouchableOpacity>
          <SoundToggle enabled={soundEnabled} onToggle={() => setSoundEnabled(!soundEnabled)} />
          <PushToggle enabled={pushEnabled} busy={pushBusy} onToggle={togglePush} />
        </View>

        <LinearGradient colors={gradients.sunset} start={{ x: 0.1, y: 0 }} end={{ x: 0.9, y: 1 }} style={styles.dealerCardBanner}>
          <Text style={styles.dealerCardTitle}>
            🃏 {players[roomState.dealerIndex].name} deals the {round.faceUpCard.rank} of {round.faceUpCard.suit}
          </Text>
          <View style={styles.dealerCardImageWrap}>
            <Card card={round.faceUpCard} />
          </View>
          <Text style={styles.dealerCardSubtitle}>
            Dealer wins ${round.wonAmount} instantly! Recast your bet to continue with the same hand.
          </Text>
        </LinearGradient>

        {settleUpPanel}

        <View style={styles.playerList}>
          {players.map((p, i) => (
            <GlassPanel key={i} style={styles.recastRow}>
              <View style={styles.recastNameCol}>
                <Text style={styles.recastName}>
                  {p.name}
                  {i === you ? " (you)" : ""}
                </Text>
                <NetPill player={p} delta={roundDeltaFor(i)} startingBalance={roomState.startingBalance} />
              </View>
              <View style={styles.recastStatusCol}>
                <Text style={round.recastReady[i] ? styles.recastDone : styles.recastPending}>
                  {round.recastReady[i] ? "✓ recast" : p.connected ? "waiting…" : "disconnected"}
                </Text>
                {!round.recastReady[i] && p.connected && i !== you && round.skipAvailableAt != null && now >= round.skipAvailableAt && (
                  <TouchableOpacity onPress={() => skipStuckPlayer(i)} disabled={busy} activeOpacity={0.7} hitSlop={TOUCH_PAD}>
                    <Text style={styles.skipLinkText}>⏭ skip</Text>
                  </TouchableOpacity>
                )}
              </View>
            </GlassPanel>
          ))}
        </View>

        {error ? <Text style={styles.error}>{error}</Text> : null}

        {iHaveRecast ? (
          <Text style={styles.waitingText}>Waiting for everyone else to recast…</Text>
        ) : (
          <GradientButton onPress={() => act("recast-bet")} disabled={busy} style={styles.actionButton}>
            {busy ? "…" : `Recast $${packAmount} ante`}
          </GradientButton>
        )}
      </ScrollView>
      {payOverlay}
      </View>
    );
  }

  const isInstantWin = round.phase === "instant-win";
  const isRoundOver = roomState.status === "round-over";
  // A knock that leaves someone with 2+ cards blocks everything else (no
  // flips, no other knocks) until that player places their next target.
  const pendingPlacement = round.pendingPlacement;
  const placementPending =
    !isInstantWin && !isRoundOver && pendingPlacement !== null && pendingPlacement !== undefined;
  const isMyPendingPlacement = placementPending && pendingPlacement === you;
  // turnIndex only ever controls who's on the hook to flip the deck when
  // nobody has a match — matching itself is open to everyone, any time.
  const isMyFlipTurn = !isInstantWin && !isRoundOver && !placementPending && round.turnIndex === you;
  // A brief global cooldown between flips (see FLIP_COOLDOWN_MS on the
  // server) so cards can't be rapid-tapped through faster than anyone can
  // actually see them — flipAvailableAt is a shared server timestamp, so
  // this shows the same countdown on every player's screen, not just the
  // flip-turn player's.
  const flipCooldownRemainingMs = round.flipAvailableAt ? Math.max(0, round.flipAvailableAt - now) : 0;
  const flipOnCooldown = flipCooldownRemainingMs > 0;
  // Same idea, but for knocking: a brief window after any new target card
  // appears (flip, deck-refill, or a placed target) before the first knock
  // on it is accepted, so the fastest tapper can't claim it before everyone
  // else has even seen it. knockAvailableAt is a shared server timestamp,
  // so every player's screen shows the same countdown.
  const knockCooldownRemainingMs = round.knockAvailableAt ? Math.max(0, round.knockAvailableAt - now) : 0;
  const knockOnCooldown = knockCooldownRemainingMs > 0;
  // Whoever just flipped the current target gets first right to knock it
  // themselves, immediately — see flipPriorityIdx in rooms.js — so THEY
  // aren't held to the cooldown that still applies to everyone else.
  const hasFlipPriority = round.flipPriorityIdx === you;
  const knockBlockedByCooldown = knockOnCooldown && !hasFlipPriority;

  // The table layout (deck, target card, everyone's hand) is ALWAYS shown,
  // regardless of how the round resolves — an instant win just adds a
  // banner on top instead of replacing the table with a different view.
  const winnerSet = isInstantWin
    ? new Set(round.winnerIndices || [])
    : typeof round.winnerIndex === "number"
    ? new Set([round.winnerIndex])
    : new Set();
  const isSplit = winnerSet.size > 1;
  // Only the winner of the last hand decides when the next one deals (see
  // dealNextHand in rooms.js) — winnerSet is exactly that same set of seat
  // indices, computed the same way server-side (_lastWinnerIndices).
  const iAmWinner = winnerSet.has(you);
  const winnerNames = [...winnerSet].map((i) => players[i].name).join(" and ");
  const opponents = players.map((p, i) => ({ p, i })).filter((o) => o.i !== you);
  // Narrower per seat as more opponents crowd the arc, so up to 5 still
  // fit around the oval without piling on top of each other.
  const seatWidth = Math.round((opponents.length >= 5 ? 58 : opponents.length >= 4 ? 66 : opponents.length >= 3 ? 76 : 84) * scale);
  // Matches seatPosition's TOP_SIDE tiers plus room for a seat's content
  // (name + net pill + fanned hand) — fewer opponents sit higher, so they
  // don't need as tall a container.
  const ovalHeight = Math.round((opponents.length <= 2 ? 112 : opponents.length === 3 ? 128 : opponents.length === 4 ? 142 : 152) * scale);

  return (
    <View style={styles.screen}>
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.headerRow}>
        <Animated.Text style={[styles.potText, { transform: [{ scale: potBump }] }]}>Pot: ${potAmount}</Animated.Text>
        <GlassPanel style={styles.packBadge} radius={999}>
          <Text style={styles.packText}>Pack {packAmount}</Text>
        </GlassPanel>
      </View>

      {/* Leave room moves down into winnerActionsRow once the round ends
          (see below) — keeping both here AND there, right on top of a
          glowing winner banner, was a wall of competing controls. Sound/
          Notify stay put always; they're small, lightweight prefs, not
          part of the "what next" decision. */}
      <View style={styles.topLinksRow}>
        {!(isInstantWin || isRoundOver) && (
          <TouchableOpacity onPress={handleLeave} disabled={busy} activeOpacity={0.7} hitSlop={TOUCH_PAD}>
            <Text style={styles.leaveText}>Leave room</Text>
          </TouchableOpacity>
        )}
        <SoundToggle enabled={soundEnabled} onToggle={() => setSoundEnabled(!soundEnabled)} />
        <PushToggle enabled={pushEnabled} busy={pushBusy} onToggle={togglePush} />
      </View>

      {winnerSet.size > 0 && (
        <WinnerBanner
          isSplit={isSplit}
          names={[...winnerSet].map((i) => players[i].name).join(" & ")}
          categoryText={
            isInstantWin ? `Instant win — ${CATEGORY_LABEL[round.category] || round.category}` : "Matched their whole hand"
          }
        />
      )}

      {/* Right where the winner's announced, not buried below the whole
          table — so the decision to continue, invite more players, or
          leave is immediate, and it's the ONE place those controls live
          once the round ends (not duplicated up in topLinksRow too). */}
      {(isInstantWin || isRoundOver) && settleUpPanel}

      {(isInstantWin || isRoundOver) && (
        <>
          <View style={styles.winnerActionsRow}>
            <GradientButton variant="secondary" onPress={handleLeave} disabled={busy} style={styles.winnerActionButton}>
              Leave room
            </GradientButton>
            {iAmWinner ? (
              <GradientButton onPress={() => act("deal-next-hand")} disabled={busy} style={styles.winnerActionButton}>
                {busy ? "…" : "Deal next hand"}
              </GradientButton>
            ) : round.nextRoundReady && round.nextRoundReady[you] ? (
              <View style={[styles.winnerActionButton, styles.imInDone]}>
                <Text style={styles.imInDoneText}>✓ You're in</Text>
              </View>
            ) : (
              <GradientButton onPress={() => act("ready-for-next-round")} disabled={busy} style={styles.winnerActionButton}>
                {busy ? "…" : "I'm in"}
              </GradientButton>
            )}
          </View>
          <Text style={styles.waitingText}>
            {iAmWinner
              ? "You won. Deal when the table's squared up."
              : `Waiting for ${winnerNames} to deal. Not playing the next hand? Leave before they deal; everyone still seated antes in.`}
          </Text>
        </>
      )}
      {isRoundOver && players.length < 6 && (
        <View style={styles.inviteRow}>
          <InviteButton onPress={handleShare} copied={linkCopied} />
        </View>
      )}

      {/* Whose turn it is, stated outright — the gold name on an opponent's
          seat and the small hint line at the bottom were easy to miss. */}
      {!isInstantWin && !isRoundOver && (
        <TurnBanner
          turnKey={placementPending ? `place-${pendingPlacement}` : `flip-${round.turnIndex}`}
          isMe={placementPending ? isMyPendingPlacement : isMyFlipTurn}
          playerName={players[placementPending ? pendingPlacement : round.turnIndex].name}
          kind={placementPending ? "place" : "flip"}
          canSkip={
            !(placementPending ? isMyPendingPlacement : isMyFlipTurn) &&
            round.skipAvailableAt != null &&
            now >= round.skipAvailableAt
          }
          busy={busy}
          onSkip={() => skipStuckPlayer(placementPending ? pendingPlacement : round.turnIndex)}
        />
      )}

      {/* Between-rounds only — never shown while a round is actively in
          progress, so it can't clutter the live table layout. */}
      {(isInstantWin || isRoundOver) && <RoundHistoryPanel history={roomState.history} />}
      {(isInstantWin || isRoundOver) && <ActivityLogPanel log={roomState.log} />}

      {/* Opponents seated around the top arc of an oval table — you sit at
          the bottom (see "Your hand" below the table surface). */}
      <View style={[styles.tableOval, { height: ovalHeight }]}>
        {opponents.map(({ p, i }, seatIdx) => (
          <View key={i} style={[styles.seat, { width: seatWidth, marginLeft: -seatWidth / 2 }, seatPosition(seatIdx, opponents.length)]}>
            {/* Whose flip-turn/placing it is reads from the gold name color
                alone here — a text suffix doesn't fit once seats get tight
                with 4-5 opponents; the recast screen's player list still
                spells it out in full since it has room to. */}
            <Text
              style={[
                styles.opponentName,
                (isFlipTurn(round, isInstantWin, isRoundOver, i) || round.pendingPlacement === i) && styles.activeName,
              ]}
              numberOfLines={1}
            >
              {p.name}
              {winnerSet.has(i) ? " 🏆" : ""}
            </Text>
            <NetPill player={p} size="tiny" delta={roundDeltaFor(i)} startingBalance={roomState.startingBalance} />
            <Hand cards={displayHandFor(i)} size="small" fan dealFrom="below" maxWidth={seatWidth} />
          </View>
        ))}
      </View>

      {!isInstantWin && !isRoundOver && round.lastKnock && (
        <KnockBanner playerName={round.lastKnock.playerName} card={round.lastKnock.card} />
      )}

      {/* The actual "table" — a felt surface the deck and target card sit
          on, with a warm rail trim, instead of cards floating directly on
          the app's ambient background. */}
      <LinearGradient colors={gradients.felt} start={{ x: 0.5, y: 0 }} end={{ x: 0.5, y: 1 }} style={styles.tableSurface}>
        <View style={styles.tableRow}>
          <View style={styles.pileBlock}>
            <Text style={styles.pileLabel}>Deck</Text>
            <Card card={null} onPress={tapDeck} tappable={isMyFlipTurn && !flipOnCooldown} disabled={!isMyFlipTurn || busy || flipOnCooldown} />
            <Text style={styles.pileCount}>{round.deckCount} left</Text>
            {isMyFlipTurn ? (
              <Text style={styles.tapHint}>
                {flipOnCooldown ? `wait ${Math.ceil(flipCooldownRemainingMs / 1000)}s…` : "tap if no match"}
              </Text>
            ) : null}
          </View>

          <View style={styles.pileBlock}>
            <Text style={styles.pileLabel}>
              {isInstantWin && round.faceUpCard
                ? "Dealer's card"
                : round.faceUpCard
                ? "Match this card"
                : placementPending
                ? "Choosing new target…"
                : "No flip needed"}
            </Text>
            {/* The knock "impact" ring wraps whichever of these two is
                showing — a knock that leaves 2+ cards clears faceUpCard to
                null THE SAME render as the knock itself (see
                placementPending), so the ring needs somewhere to anchor
                even when there's no card left to wrap, or it would just
                silently never show for that case. */}
            <View style={styles.knockFlashAnchor}>
              {round.faceUpCard ? (
                <Card
                  card={round.faceUpCard}
                  onPress={tapTargetCard}
                  tappable={!isInstantWin && !isRoundOver && !knockBlockedByCooldown}
                  selected={selectingMatch}
                  disabled={isInstantWin || isRoundOver || busy || knockBlockedByCooldown}
                />
              ) : (
                <View style={styles.emptyPileSlot}>
                  <Text style={styles.emptyPileText}>—</Text>
                </View>
              )}
              {/* A border around the card/slot itself (not a blob tucked
                  behind it, which the card's own opaque face would just
                  hide) so it's never masked, and bright/saturated enough to
                  actually read against the felt's own dark green backdrop. */}
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.knockFlash,
                  { opacity: knockFlash, transform: [{ scale: knockFlash.interpolate({ inputRange: [0, 1], outputRange: [1, 1.12] }) }] },
                ]}
              />
            </View>
            <Text style={styles.pileCount}>{round.tablePileCount} retired</Text>
            {!isInstantWin && !isRoundOver && round.faceUpCard ? (
              <Text style={styles.tapHint}>
                {knockBlockedByCooldown
                  ? `wait ${Math.ceil(knockCooldownRemainingMs / 1000)}s…`
                  : hasFlipPriority && knockOnCooldown
                  ? "you flipped it — tap first if you want it"
                  : selectingMatch
                  ? "tap again to cancel"
                  : "tap if you have a match"}
              </Text>
            ) : null}
          </View>
        </View>
      </LinearGradient>

      <View style={styles.yourBlock}>
        <Text style={styles.yourLabel}>
          Your hand
          {winnerSet.has(you) ? " 🏆" : ""}
        </Text>
        <NetPill player={players[you]} size="large" delta={roundDeltaFor(you)} startingBalance={roomState.startingBalance} />
        {!isInstantWin && !isRoundOver ? (
          <Text style={styles.turnHint}>
            {isMyPendingPlacement
              ? "You matched! Tap a card from your hand to place as the new target"
              : selectingMatch
              ? "Now tap the card in your hand that matches"
              : placementPending
              ? `Waiting for ${players[pendingPlacement].name} to place a new target card`
              : knockBlockedByCooldown
              ? "Give everyone a moment to look before matching opens up"
              : "Tap the target card any time you think you have a match"}
          </Text>
        ) : null}
        <Hand
          cards={displayHandFor(you)}
          onCardPress={isMyPendingPlacement ? placeCard : selectingMatch ? tapCard : undefined}
          disabled={busy}
          dealFrom="above"
          fan
        />
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {!isInstantWin && !isRoundOver && !selectingMatch && !placementPending && (
        <Text style={styles.waitingText}>
          {isMyFlipTurn
            ? flipOnCooldown
              ? "Nobody's matched yet — give everyone a moment before the next flip"
              : "Nobody's matched yet — tap the deck to flip if you have none"
            : `${players[round.turnIndex].name} flips next if nobody matches`}
        </Text>
      )}

      {(isInstantWin || isRoundOver) && (
        <>
          {/* The winner decides when the next hand deals (see dealNextHand
              in rooms.js) — everyone else's "I'm in" is informational, not
              a vote; the winner can deal regardless of who's tapped it. */}
          <View style={styles.playerList}>
            {players.map((p, i) => {
              const isWinnerRow = winnerSet.has(i);
              return (
                <GlassPanel key={i} style={styles.recastRow}>
                  <View style={styles.recastNameCol}>
                    <Text style={styles.recastName}>
                      {p.name}
                      {i === you ? " (you)" : ""}
                    </Text>
                    <NetPill player={p} delta={roundDeltaFor(i)} startingBalance={roomState.startingBalance} />
                  </View>
                  <View style={styles.recastStatusCol}>
                    <Text
                      style={
                        isWinnerRow || (round.nextRoundReady && round.nextRoundReady[i]) ? styles.recastDone : styles.recastPending
                      }
                    >
                      {isWinnerRow
                        ? "🃏 deals next"
                        : round.nextRoundReady && round.nextRoundReady[i]
                        ? "✓ in"
                        : p.connected
                        ? "waiting…"
                        : "disconnected"}
                    </Text>
                    {isWinnerRow && i !== you && round.skipAvailableAt != null && now >= round.skipAvailableAt && (
                      <TouchableOpacity onPress={() => skipStuckPlayer(i)} disabled={busy} activeOpacity={0.7} hitSlop={TOUCH_PAD}>
                        <Text style={styles.skipLinkText}>⏭ deal for them</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </GlassPanel>
              );
            })}
          </View>
        </>
      )}
    </ScrollView>
    {payOverlay}
    </View>
  );
}

/**
 * States whose turn it is: either to flip the deck (when nobody has a match)
 * or, after a knock leaves someone with 2+ cards, to place their next target.
 * Pops in fresh whenever the turn changes hands; the viewer's own turn gets
 * the gold treatment so it's unmistakable without reading the name.
 */
function TurnBanner({ turnKey, isMe, playerName, kind, canSkip, busy, onSkip }) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    enter.setValue(0);
    Animated.spring(enter, { toValue: 1, useNativeDriver: true, speed: 16, bounciness: 8 }).start();
  }, [turnKey]);

  // A slow breathing glow while it's genuinely your turn — the same
  // "something here wants your attention" language Card already uses for
  // a tappable card, applied to the banner that's telling you WHY.
  const glow = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!isMe) {
      glow.setValue(0);
      return undefined;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration: 900, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
        Animated.timing(glow, { toValue: 0, duration: 900, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [isMe]);

  const title = isMe
    ? kind === "place" ? "🃏 Your turn — place a new target card" : "🎯 It's your turn!"
    : kind === "place" ? `🃏 It's ${playerName}'s turn — placing a new target` : `⏳ It's ${playerName}'s turn`;
  const sub = isMe
    ? kind === "place" ? "Tap a card from your hand" : "Tap the deck to flip if nobody's matched"
    : kind === "place" ? null : "They flip the deck if nobody matches";

  return (
    <Animated.View
      style={{
        opacity: enter,
        transform: [{ scale: enter.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] }) }],
        width: "100%",
        marginBottom: 12,
        shadowColor: colors.sunGold,
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: glow.interpolate({ inputRange: [0, 1], outputRange: [0.15, 0.55] }),
        shadowRadius: glow.interpolate({ inputRange: [0, 1], outputRange: [6, 16] }),
      }}
    >
      <GlassPanel style={styles.turnBanner} borderColor={isMe ? colors.sunGold : colors.aquaDim}>
        <Text style={[styles.turnBannerTitle, isMe && styles.turnBannerTitleMe]}>{title}</Text>
        {sub ? <Text style={styles.turnBannerSub}>{sub}</Text> : null}
        {canSkip && (
          <TouchableOpacity onPress={onSkip} disabled={busy} activeOpacity={0.7} hitSlop={TOUCH_PAD} style={styles.skipLink}>
            <Text style={styles.skipLinkText}>{busy ? "…" : `⏭ ${playerName} is taking a while — skip for them`}</Text>
          </TouchableOpacity>
        )}
      </GlassPanel>
    </Animated.View>
  );
}

/** A clear, dedicated callout for the most recent knock — pops in fresh each time. */
function KnockBanner({ playerName, card }) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    enter.setValue(0);
    Animated.spring(enter, { toValue: 1, useNativeDriver: true, speed: 16, bounciness: 8 }).start();
  }, [card.id, playerName]);

  return (
    <Animated.View
      style={{
        opacity: enter,
        transform: [{ scale: enter.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) }],
        width: "100%",
        marginBottom: 16,
      }}
    >
      <GlassPanel style={styles.knockBanner} borderColor={colors.sunGold}>
        <Text style={styles.knockText}>
          🔔 {playerName} knocked the {card.rank} of {card.suit}
        </Text>
      </GlassPanel>
    </Animated.View>
  );
}

/** The gold "someone won" banner — pops and settles into place the moment it appears. */
function WinnerBanner({ isSplit, names, categoryText }) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    enter.setValue(0);
    Animated.spring(enter, { toValue: 1, useNativeDriver: true, speed: 14, bounciness: 10 }).start();
  }, []);

  return (
    <Animated.View
      style={{
        opacity: enter,
        width: "100%",
        marginBottom: 16,
        transform: [
          { scale: enter.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) },
          { translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [-14, 0] }) },
        ],
      }}
    >
      <LinearGradient colors={gradients.sunset} start={{ x: 0.1, y: 0 }} end={{ x: 0.9, y: 1 }} style={styles.winnerBanner}>
        <Text style={styles.winnerTitle}>
          🏆 {isSplit ? "Split Pot!" : "Winner!"} {names}
        </Text>
        <Text style={styles.winnerCategory}>{categoryText}</Text>
      </LinearGradient>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  container: { ...centeredContent, padding: 20, paddingTop: 56, alignItems: "center" },
  info: { color: "#fff", fontSize: 16 },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", width: "100%", marginBottom: 16 },
  potText: { color: colors.sunGold, fontSize: 20, fontWeight: "800", letterSpacing: 0.2, textShadowColor: "rgba(245,167,90,0.4)", textShadowRadius: 10, textShadowOffset: { width: 0, height: 0 } },
  packBadge: { paddingHorizontal: 12, paddingVertical: 4 },
  packText: { color: colors.textPrimary, fontSize: 13 },
  winnerBanner: {
    borderRadius: 16, padding: 16, width: "100%", alignItems: "center",
    shadowColor: colors.sunCoral, shadowOpacity: 0.4, shadowOffset: { width: 0, height: 8 }, shadowRadius: 20, elevation: 6,
  },
  winnerTitle: { color: "#2a1a0a", fontWeight: "800", fontSize: 17, textAlign: "center" },
  winnerCategory: { color: "#4a2f14", fontSize: 13, marginTop: 4 },
  winnerActionsRow: { flexDirection: "row", width: "100%", gap: 12, marginBottom: 16 },
  winnerActionButton: { flex: 1 },
  imInDone: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: colors.positive,
    borderRadius: 16,
    paddingVertical: 15,
  },
  imInDoneText: { color: colors.positive, fontWeight: "800", fontSize: 16 },
  inviteRow: { width: "100%", alignItems: "center", marginBottom: 16 },
  turnBanner: { paddingVertical: 10, paddingHorizontal: 14, alignItems: "center" },
  turnBannerTitle: { color: colors.textPrimary, fontWeight: "700", fontSize: 14, textAlign: "center" },
  turnBannerTitleMe: { color: colors.sunGold, fontWeight: "800", fontSize: 16 },
  turnBannerSub: { color: colors.textMuted, fontSize: 12, marginTop: 3, textAlign: "center" },
  skipLink: { marginTop: 8 },
  skipLinkText: { color: colors.sunGold, fontSize: 11.5, fontWeight: "700", textDecorationLine: "underline" },
  knockBanner: { paddingVertical: 10, paddingHorizontal: 14, alignItems: "center" },
  knockText: { color: colors.sunGold, fontWeight: "700", fontSize: 13 },
  dealerCardBanner: {
    borderRadius: 16, padding: 16, marginBottom: 16, width: "100%", alignItems: "center",
    shadowColor: colors.sunCoral, shadowOpacity: 0.4, shadowOffset: { width: 0, height: 8 }, shadowRadius: 20, elevation: 6,
  },
  dealerCardTitle: { color: "#2a1a0a", fontWeight: "800", fontSize: 16, textAlign: "center" },
  dealerCardImageWrap: { marginTop: 10 },
  dealerCardSubtitle: { color: "#4a2f14", fontSize: 13, marginTop: 6, textAlign: "center" },
  playerList: { width: "100%", marginBottom: 20 },
  recastRow: {
    flexDirection: "row", justifyContent: "space-between", alignItems: "center",
    paddingHorizontal: 14, paddingVertical: 12, marginBottom: 8,
  },
  recastName: { color: "#fff", fontSize: 16 },
  recastNameCol: { alignItems: "flex-start" },
  recastStatusCol: { alignItems: "flex-end" },
  recastDone: { color: colors.positive, fontSize: 13, fontWeight: "700" },
  recastPending: { color: colors.textMuted, fontSize: 13 },
  netPill: { paddingHorizontal: 10, paddingVertical: 3, marginTop: 3, marginBottom: 6 },
  netPillLarge: { paddingHorizontal: 14, paddingVertical: 5, marginBottom: 10 },
  netPillTiny: { paddingHorizontal: 6, paddingVertical: 1, marginTop: 1, marginBottom: 3 },
  netPillText: { fontSize: 11, fontWeight: "700" },
  netPillTextLarge: { fontSize: 13.5 },
  netPillTextTiny: { fontSize: 9 },
  netTextPositive: { color: colors.positive },
  netTextNegative: { color: colors.negative },
  netTextZero: { color: colors.textMuted },
  netDeltaText: { fontSize: 9, fontWeight: "700", marginTop: 1, textAlign: "center" },
  netDeltaTextLarge: { fontSize: 12 },
  // The oval opponents sit around — position:relative so each seat's
  // position:absolute + percentage left/top resolves against ITS bounds,
  // not the whole screen.
  tableOval: { width: "100%", position: "relative", marginBottom: 10 },
  seat: { position: "absolute", alignItems: "center" },
  opponentName: { color: colors.textPrimary, marginBottom: 4, fontSize: 12 },
  activeName: { color: colors.sunGold, fontWeight: "700" },
  tableSurface: {
    width: "100%",
    borderRadius: 22,
    paddingVertical: 22,
    paddingHorizontal: 16,
    marginBottom: 20,
    borderWidth: 2,
    borderColor: colors.rail,
    shadowColor: "#06211d",
    shadowOpacity: 0.4,
    shadowOffset: { width: 0, height: 10 },
    shadowRadius: 18,
    elevation: 6,
  },
  tableRow: { flexDirection: "row", justifyContent: "center", gap: 30 },
  pileBlock: { alignItems: "center", marginHorizontal: 10 },
  // A plain shrink-wrap around the target Card — exists only so knockFlash
  // (below) has something sized exactly like the card to inset against,
  // without needing to know the card's pixel dimensions.
  knockFlashAnchor: { position: "relative" },
  knockFlash: {
    position: "absolute",
    // -10 rather than a tighter inset: the target card can be showing
    // Card's own `selected` state at the same moment (briefly, while
    // waiting on the tap-card ack), which grows it ~15% — at the top of
    // useScale()'s range that growth alone eats most of a smaller inset,
    // so this stays clear of the card's edge even then.
    top: -10,
    left: -10,
    right: -10,
    bottom: -10,
    borderRadius: radius.lg + 10,
    borderWidth: 4,
    // A bright, saturated green (not colors.positive's soft pastel — that
    // blends right into the felt's own dark green/teal backdrop) with a
    // matching glow, so it reads as a clear ring around the card instead
    // of a blob the opaque card face would otherwise just hide.
    borderColor: "#3ef08a",
    backgroundColor: "rgba(62,240,138,0.18)",
    shadowColor: "#3ef08a",
    shadowOpacity: 0.9,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 0 },
    // shadowColor/Opacity/Radius/Offset only render on Android when paired
    // with elevation (see theme.js's shadows presets and Card's own
    // tappable/selected glow) — without it, Android would only show the
    // faint border + fill, missing the glow that's most of the point here.
    elevation: 10,
  },
  pileLabel: { color: colors.textMuted, marginBottom: 6, fontSize: 12 },
  pileCount: { color: colors.textMuted, fontSize: 11, marginTop: 6 },
  emptyPileSlot: {
    // Matches Card's own radius.lg — the knock ring insets around whichever
    // of this or a real Card is showing, using one shared borderRadius; a
    // mismatched radius here would make the ring's corners visibly not
    // track this slot's corners.
    width: 56, height: 78, borderRadius: radius.lg, borderWidth: 1.5, borderColor: colors.aquaDim, borderStyle: "dashed",
    alignItems: "center", justifyContent: "center",
  },
  emptyPileText: { color: colors.aqua, fontSize: 20 },
  tapHint: { color: colors.sunGold, fontSize: 10.5, marginTop: 4, fontStyle: "italic" },
  yourBlock: { alignItems: "center", marginBottom: 20 },
  yourLabel: { color: "#fff", fontWeight: "700", marginBottom: 8, fontSize: 15 },
  turnHint: { color: colors.sunGold, fontSize: 12.5, marginBottom: 10, textAlign: "center" },
  waitingText: { color: colors.textMuted, fontSize: 13, marginBottom: 16, textAlign: "center" },
  error: { color: colors.negative, marginBottom: 12 },
  actionButton: { width: "100%", marginBottom: 24 },
  leaveTopButton: { marginBottom: 16 },
  topLinksRow: { flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 20, marginBottom: 16 },
  leaveText: { color: colors.negative, fontSize: 14 },
  soundToggle: { paddingHorizontal: 10, paddingVertical: 4 },
  soundToggleText: { fontSize: 12.5, fontWeight: "700" },
});
