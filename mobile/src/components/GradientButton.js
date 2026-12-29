import React, { useRef } from "react";
import { Text, View, StyleSheet, Pressable, Animated } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import { BlurView } from "expo-blur";
import * as Haptics from "expo-haptics";
import { colors, gradients } from "../theme";

/**
 * Shared button used across every screen so the app has one consistent,
 * "modern" tap target: a gold gradient for the primary action, a frosted
 * glass look (same language as GlassPanel) for the secondary one — both
 * with a glossy top sheen for depth, a warm ambient glow on the primary,
 * and a soft press-down animation instead of the flat opacity blink
 * TouchableOpacity gives you by default.
 *
 * The glow/shadow lives on an un-clipped OUTER view and the sheen lives on
 * an INNER view with its own overflow:hidden — elevation gets clipped away
 * on Android if a single view tries to do both at once.
 */
export default function GradientButton({ onPress, disabled, children, variant = "primary", style, label: spokenLabel }) {
  const scale = useRef(new Animated.Value(1)).current;

  function onPressIn() {
    if (disabled) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    Animated.spring(scale, { toValue: 0.97, useNativeDriver: true, speed: 30, bounciness: 4 }).start();
  }
  function onPressOut() {
    Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 20, bounciness: 8 }).start();
  }

  const label = typeof children === "string" ? <Text style={variant === "primary" ? styles.primaryText : styles.secondaryText}>{children}</Text> : children;

  if (variant === "secondary") {
    return (
      <Pressable role="button" aria-label={spokenLabel} onPress={onPress} onPressIn={onPressIn} onPressOut={onPressOut} disabled={disabled}>
        <Animated.View style={[{ transform: [{ scale }] }, style]}>
          <BlurView intensity={28} tint="dark" style={[styles.secondary, disabled && styles.disabledSecondary]}>
            <LinearGradient
              colors={["rgba(255,255,255,0.10)", "rgba(255,255,255,0)"]}
              style={styles.sheen}
              pointerEvents="none"
            />
            {label}
          </BlurView>
        </Animated.View>
      </Pressable>
    );
  }

  return (
    <Pressable role="button" aria-label={spokenLabel} onPress={onPress} onPressIn={onPressIn} onPressOut={onPressOut} disabled={disabled}>
      <Animated.View style={[{ transform: [{ scale }] }, style]}>
        {disabled ? (
          <View style={[styles.glowWrap, styles.disabledGlow]}>
            <View style={[styles.primary, styles.disabledPrimary]}>{label}</View>
          </View>
        ) : (
          <View style={styles.glowWrap}>
            <LinearGradient colors={gradients.sunset} start={{ x: 0.1, y: 0 }} end={{ x: 0.9, y: 1 }} style={styles.primary}>
              <LinearGradient
                colors={["rgba(255,255,255,0.4)", "rgba(255,255,255,0)"]}
                style={styles.sheen}
                pointerEvents="none"
              />
              <View style={styles.topHighlight} pointerEvents="none" />
              {label}
            </LinearGradient>
          </View>
        )}
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Unclipped so the warm ambient glow isn't cut off — see the overflow
  // note above.
  glowWrap: {
    borderRadius: 16,
    shadowColor: colors.sunCoral,
    shadowOpacity: 0.4,
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 20,
    elevation: 5,
  },
  disabledGlow: { shadowOpacity: 0 },
  primary: {
    borderRadius: 16,
    paddingVertical: 15,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  disabledPrimary: { backgroundColor: "#4a4640" },
  primaryText: { color: "#2a1a0a", fontWeight: "800", fontSize: 16, letterSpacing: 0.2 },
  // A glassy highlight across the top half — the same "lit from above"
  // cue the card faces and the app icon use.
  sheen: { position: "absolute", top: 0, left: 0, right: 0, height: "62%" },
  topHighlight: { position: "absolute", top: 0, left: 10, right: 10, height: 1, backgroundColor: "rgba(255,255,255,0.55)" },
  secondary: {
    borderRadius: 16,
    paddingVertical: 15,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: colors.aquaDim,
    backgroundColor: colors.glassBg,
    overflow: "hidden",
  },
  disabledSecondary: { opacity: 0.5 },
  secondaryText: { color: colors.textPrimary, fontWeight: "700", fontSize: 16 },
});
