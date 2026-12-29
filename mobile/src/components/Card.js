import React, { useEffect, useRef } from "react";
import { View, Text, StyleSheet, Pressable, Animated, Easing } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import * as Haptics from "expo-haptics";
import { useScale } from "../responsive";
import { colors, gradients, radius, shadows } from "../theme";
import { cardName } from "../a11y";
import { useReducedMotion } from "../useReducedMotion";

const RED_SUITS = new Set(["hearts", "diamonds"]);
const SUIT_SYMBOL = { hearts: "♥", diamonds: "♦", spades: "♠", clubs: "♣" };

const GOLD = colors.sunAmber;
// Gold stays the "you can tap this" invitation (the deck, the target card
// before it's tapped, your hand once you're matching) — selecting one
// (tapping the target card) switches to green, same bright green the knock
// ring uses, so "I've picked this" reads as a distinct, deliberate state
// rather than just a brighter version of the same ambient gold.
const GREEN_SELECTED = "#3ef08a";

/**
 * Renders one playing card. Pass `card = null` for a hidden opponent card
 * (renders a face-down back).
 *
 * Pass `onPress` to make the card tappable (used on your own hand during
 * the Matching Phase — tapping a card is how you knock it in, asserting it
 * matches the target rank; the server validates that and rejects a bad
 * guess). Pass `disabled` to visually dim a tappable card without removing
 * the handler entirely (kept for a11y/consistency with the deck pile).
 *
 * `tappable` draws a soft pulsing gold glow to say "you can act on this
 * right now" (deck on your flip-turn, target card any time, hand cards
 * while you're selecting a match or placing a target). `selected` draws a
 * brighter, faster pulse for "this is the one you've picked." `index`
 * staggers the entrance animation when a whole hand renders at once.
 *
 * `dealFrom` — "below" or "above" — makes the entrance read as a card
 * being dealt IN from that direction (a slide + slight rotation, settling
 * into place) instead of the default gentle upward pop. `cardStyle` merges
 * into the card face/back's own style (overriding its default
 * marginHorizontal) — used by Hand's `fan` mode to overlap cards; a plain
 * outer `style` wouldn't work for this since the card's margin is what
 * inflates its effective footprint in the row, not the wrapper's own.
 */
export default function Card({ card, size = "normal", onPress, disabled, tappable, selected, index = 0, dealFrom, cardStyle, label, decorative }) {
  const scale = useScale();
  const baseWidth = size === "small" ? 44 : 64;
  const baseHeight = size === "small" ? 62 : 90;
  const dims = { width: Math.round(baseWidth * scale), height: Math.round(baseHeight * scale) };
  const rankFontSize = Math.round((size === "small" ? 14 : 20) * scale);
  const suitFontSize = Math.round((size === "small" ? 13 : 19) * scale);
  const cornerRankFontSize = Math.round((size === "small" ? 8 : 11) * scale);
  const cornerSuitFontSize = Math.round((size === "small" ? 7 : 9.5) * scale);
  const isRed = card && RED_SUITS.has(card.suit);

  // Entrance: a smooth slide-and-settle, staggered by `index` so a hand
  // deals in one card after another instead of all snapping in at once.
  const entrance = useRef(new Animated.Value(0)).current;
  // Re-key the entrance animation to the card's identity (or "back" for a
  // hidden card) so a genuinely new card in this slot re-plays the pop,
  // while re-renders of the SAME card don't restart it from scratch.
  const identity = card ? card.id : "back";
  const lastIdentity = useRef(identity);
  useEffect(() => {
    if (lastIdentity.current !== identity) {
      entrance.setValue(0);
      lastIdentity.current = identity;
    }
    const anim = Animated.timing(entrance, {
      toValue: 1,
      duration: 260,
      delay: Math.min(index, 8) * 75,
      easing: Easing.out(Easing.back(1.25)),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  // Press feedback: a small tactile squash on press-in, spring back on release.
  const pressScale = useRef(new Animated.Value(1)).current;
  function onPressIn() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    Animated.spring(pressScale, { toValue: 0.93, useNativeDriver: true, speed: 30, bounciness: 6 }).start();
  }
  function onPressOut() {
    Animated.spring(pressScale, { toValue: 1, useNativeDriver: true, speed: 20, bounciness: 8 }).start();
  }

  // Desktop-web hover: lift, scale up, and sweep a foil sheen across the
  // face. onHoverIn/Out are react-native-web-only — native touch screens
  // never fire them, so this is purely additive there. Only meaningful for
  // a card that's actually actionable; a read-only opponent card hovering
  // up would read as broken, not premium.
  const canHover = !disabled && (!!onPress || tappable);
  const hover = useRef(new Animated.Value(0)).current;
  function onHoverIn() {
    if (!canHover) return;
    Animated.timing(hover, { toValue: 1, duration: 180, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
  }
  function onHoverOut() {
    Animated.timing(hover, { toValue: 0, duration: 220, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
  }
  const hoverScale = hover.interpolate({ inputRange: [0, 1], outputRange: [1, 1.08] });
  const hoverLift = hover.interpolate({ inputRange: [0, 1], outputRange: [0, -10] });
  const sheenTranslate = hover.interpolate({ inputRange: [0, 1], outputRange: [-dims.width, dims.width] });
  const sheenOpacity = hover.interpolate({ inputRange: [0, 0.2, 1], outputRange: [0, 0.9, 0.9] });

  // A real size bump while `selected` — the gold border+glow below is easy
  // to miss at a glance; actually growing the card is the one cue that
  // can't be missed, so tapping the target card to say "I'm matching this"
  // reads as an unmistakable, deliberate selection, not just a highlight.
  const selectedScale = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const anim = Animated.spring(selectedScale, { toValue: selected ? 1.15 : 1, useNativeDriver: true, speed: 20, bounciness: 6 });
    anim.start();
    return () => anim.stop();
  }, [selected]);

  // A soft breathing glow for anything currently actionable, faster/brighter
  // when it's the one you've selected.
  const glow = useRef(new Animated.Value(0)).current;
  const reducedMotion = useReducedMotion();
  useEffect(() => {
    if ((!tappable && !selected) || reducedMotion) {
      // Reduced motion: a steady glow still marks the card, without pulsing.
      glow.setValue(tappable || selected ? 1 : 0);
      return undefined;
    }
    const duration = selected ? 550 : 850;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
        Animated.timing(glow, { toValue: 0, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [tappable, selected, reducedMotion]);

  const glowShadowOpacity = glow.interpolate({ inputRange: [0, 1], outputRange: [selected ? 0.45 : 0.18, selected ? 0.9 : 0.55] });
  const glowRadius = glow.interpolate({ inputRange: [0, 1], outputRange: [selected ? 6 : 3, selected ? 14 : 8] });

  // Directional dealing: "below" (opponent seats, above the table surface —
  // their cards rise up into place) and "above" (your own hand, below the
  // table surface — cards drop down into place) each start further out and
  // gently rotated, settling flat as they land, like an actual card being
  // dealt rather than just fading up in place.
  const dealDy = dealFrom === "below" ? 30 : dealFrom === "above" ? -34 : 8;
  const dealRotate = dealFrom === "below" ? "-6deg" : dealFrom === "above" ? "6deg" : "0deg";
  const entranceStyle = {
    opacity: entrance,
    transform: [
      { scale: entrance.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) },
      { translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [dealDy, 0] }) },
      { rotate: entrance.interpolate({ inputRange: [0, 1], outputRange: [dealRotate, "0deg"] }) },
    ],
  };

  // The diagonal foil sheen swept across the face on hover — present in
  // both branches so the markup is symmetric, but it's invisible (opacity
  // tracks `hover`, which never leaves 0) on a non-hoverable face-down card.
  const sheen = (
    <Animated.View pointerEvents="none" style={[styles.sheen, { opacity: sheenOpacity, transform: [{ translateX: sheenTranslate }, { rotate: "20deg" }] }]}>
      <LinearGradient colors={gradients.sheen} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );

  const face = !card ? (
    <LinearGradient colors={gradients.cardBack} start={{ x: 0.15, y: 0 }} end={{ x: 0.9, y: 1 }} style={[styles.card, dims, styles.back, cardStyle]}>
      <LinearGradient colors={["rgba(255,255,255,0.14)", "rgba(255,255,255,0)"]} pointerEvents="none" style={styles.innerHighlight} />
      {/* Sun-over-waves medallion — built from plain shapes (no icon/SVG
          library in the project) rather than an emoji glyph, which renders
          inconsistently across platforms and turns to mush at this size. */}
      <View style={styles.backEmblem}>
        <View style={styles.backSun} />
        <View style={styles.backWaveBack} />
        <View style={styles.backWaveFront} />
      </View>
      {sheen}
    </LinearGradient>
  ) : (
    <LinearGradient colors={["#fffdf7", "#f2ecdd"]} start={{ x: 0.2, y: 0 }} end={{ x: 0.85, y: 1 }} style={[styles.card, dims, styles.face, cardStyle]}>
      {/* A soft gloss catching the "light" at the top edge — the one cue
          that most reads as "a physical object with depth" rather than a
          flat rectangle, independent of the drop shadow underneath it. */}
      <LinearGradient colors={["rgba(255,255,255,0.65)", "rgba(255,255,255,0)"]} pointerEvents="none" style={styles.innerHighlight} />

      {/* Thin printed-border inset — real card stock has a rule line
          framing the design a few mm in from the trimmed edge. */}
      <View style={styles.printBorder} pointerEvents="none" />

      {/* Corner indices (top-left, and the same mirrored bottom-right) —
          the one detail that makes a card instantly read as "a real
          playing card" rather than a plain rounded rectangle. The big
          centered rank/suit stays too, for at-a-glance legibility at
          arm's length in a digital table. */}
      <View style={styles.cornerTL} pointerEvents="none">
        <Text style={[styles.cornerRank, { fontSize: cornerRankFontSize }, isRed ? styles.red : styles.black]}>{card.rank}</Text>
        <Text style={[styles.cornerSuit, { fontSize: cornerSuitFontSize }, isRed ? styles.red : styles.black]}>{SUIT_SYMBOL[card.suit]}</Text>
      </View>
      <View style={styles.cornerBR} pointerEvents="none">
        <Text style={[styles.cornerRank, { fontSize: cornerRankFontSize }, isRed ? styles.red : styles.black]}>{card.rank}</Text>
        <Text style={[styles.cornerSuit, { fontSize: cornerSuitFontSize }, isRed ? styles.red : styles.black]}>{SUIT_SYMBOL[card.suit]}</Text>
      </View>

      <Text style={[styles.rank, { fontSize: rankFontSize }, isRed ? styles.red : styles.black]}>{card.rank}</Text>
      <Text style={[styles.suit, { fontSize: suitFontSize }, isRed ? styles.red : styles.black]}>{SUIT_SYMBOL[card.suit]}</Text>
      {sheen}
    </LinearGradient>
  );

  // Layered depth, outside in: entrance (native-driven slide/fade/rotate) →
  // hover (native-driven scale + Z-lift) → ambient shadow (JS-driven, soft
  // and wide — the "floating above the felt" shadow, boosted on hover) →
  // tappable/selected glow (JS-driven gold pulse, unrelated to depth) →
  // the face itself, which already carries its own tight "contact" shadow
  // via styles.card. Four nested layers because RN can't mix native- and
  // JS-driven animated props on one View, and can't stack more than one
  // shadow per View at all — this is the only way to get a real two-shadow
  // "ambient + contact" look plus an independent hover lift.
  const content = (
    <Animated.View style={entranceStyle}>
      {/* translateY first, scales after — RN composes transforms in array
          order (like CSS), so a translate placed AFTER a scale gets scaled
          along with everything else, making the hover lift's actual
          on-screen distance grow with selectedScale too. Translating first
          keeps the lift a fixed screen-space distance regardless. */}
      <Animated.View style={{ transform: [{ translateY: hoverLift }, { scale: hoverScale }, { scale: selectedScale }] }}>
        <Animated.View
          style={{
            shadowColor: shadows.card.ambient.shadowColor,
            shadowOpacity: hover.interpolate({ inputRange: [0, 1], outputRange: [shadows.card.ambient.shadowOpacity, shadows.cardHover.ambient.shadowOpacity] }),
            shadowRadius: hover.interpolate({ inputRange: [0, 1], outputRange: [shadows.card.ambient.shadowRadius, shadows.cardHover.ambient.shadowRadius] }),
            shadowOffset: shadows.card.ambient.shadowOffset,
            elevation: shadows.card.ambient.elevation,
          }}
        >
          <Animated.View
            style={[
              (tappable || selected) && {
                shadowColor: selected ? GREEN_SELECTED : GOLD,
                shadowOpacity: glowShadowOpacity,
                shadowRadius: glowRadius,
                shadowOffset: { width: 0, height: 0 },
                elevation: selected ? 10 : 6,
              },
              (tappable || selected) && { borderRadius: radius.lg, borderWidth: selected ? 2.5 : 2, borderColor: selected ? GREEN_SELECTED : GOLD },
            ]}
          >
            {face}
          </Animated.View>
        </Animated.View>
      </Animated.View>
    </Animated.View>
  );

  if (!onPress) {
    // `decorative`: the parent already describes these cards as a group.
    return decorative ? content : <View accessible role="img" aria-label={label || cardName(card)}>{content}</View>;
  }

  return (
    <Pressable
      role="button"
      aria-label={label || cardName(card)}
      onPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      onHoverIn={onHoverIn}
      onHoverOut={onHoverOut}
      disabled={disabled}
    >
      {/* The label above says it all; "7♥7♥7♥" would only be noise. */}
      <Animated.View aria-hidden style={{ transform: [{ scale: pressScale }], opacity: disabled ? 0.5 : 1 }}>{content}</Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    alignItems: "center",
    justifyContent: "center",
    marginHorizontal: 4,
    overflow: "hidden",
    ...shadows.card.contact,
  },
  face: {},
  innerHighlight: { position: "absolute", top: 0, left: 0, right: 0, height: "42%", borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg },
  sheen: { position: "absolute", top: -20, bottom: -20, width: "55%" },
  printBorder: {
    position: "absolute",
    top: 5,
    left: 5,
    right: 5,
    bottom: 5,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: "rgba(0,0,0,0.09)",
  },
  cornerTL: { position: "absolute", top: 4, left: 5, alignItems: "center" },
  cornerBR: { position: "absolute", bottom: 4, right: 5, alignItems: "center", transform: [{ rotate: "180deg" }] },
  cornerRank: { fontWeight: "800" },
  cornerSuit: { marginTop: -1 },
  back: { borderWidth: 1, borderColor: colors.aquaDim },
  backEmblem: {
    width: "60%",
    aspectRatio: 1,
    borderRadius: 999,
    borderWidth: 1.5,
    borderColor: colors.aquaDim,
    overflow: "hidden",
    alignItems: "center",
  },
  backSun: {
    position: "absolute",
    top: "16%",
    width: "36%",
    aspectRatio: 1,
    borderRadius: 999,
    backgroundColor: colors.sunGold,
  },
  // Two oversized circles, each pushed almost entirely below the
  // medallion's bottom edge so only a thin sliver of their top arc peeks
  // in — the classic no-SVG trick for a curved "wave crest" line out of a
  // plain View. `bottom` here is deliberately NOT close to 0: for a circle
  // `width`% wide/tall, keeping only the top `visible`% of it inside the
  // container means bottom = -(width% - visible%) — e.g. a 160%-wide circle
  // showing a 26%-tall sliver needs bottom: -134%, not -38%.
  backWaveBack: {
    position: "absolute",
    bottom: "-134%",
    width: "160%",
    aspectRatio: 1,
    borderRadius: 999,
    backgroundColor: "rgba(94,231,208,0.32)",
  },
  backWaveFront: {
    position: "absolute",
    bottom: "-166%",
    width: "180%",
    aspectRatio: 1,
    borderRadius: 999,
    backgroundColor: "rgba(6,47,44,0.6)",
  },
  rank: { fontWeight: "800" },
  suit: {},
  red: { color: "#c8102e" },
  black: { color: "#171512" },
});
