import React, { useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Animated, Easing } from "react-native";
import GlassPanel from "./GlassPanel";
import { subscribeToasts } from "../toast";
import { colors } from "../theme";

const AUTO_DISMISS_MS = 3500;

const BORDER_BY_TYPE = { success: colors.positive, error: colors.negative, info: colors.aquaDim };
const DOT_BY_TYPE = { success: colors.positive, error: colors.negative, info: colors.aqua };
const ICON_BY_TYPE = { success: "✓", error: "⚠", info: "ℹ" };

function ToastItem({ toast, onDismiss }) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(enter, { toValue: 1, useNativeDriver: true, speed: 18, bounciness: 6 }).start();
    const timer = setTimeout(onDismiss, AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Animated.View
      role="alert"
      style={{
        opacity: enter,
        width: "100%",
        marginTop: 10,
        transform: [
          { translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) },
          { scale: enter.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) },
        ],
      }}
    >
      <GlassPanel style={styles.toast} borderColor={BORDER_BY_TYPE[toast.type] || BORDER_BY_TYPE.info}>
        <Text style={[styles.icon, { color: DOT_BY_TYPE[toast.type] || DOT_BY_TYPE.info }]}>{ICON_BY_TYPE[toast.type] || ICON_BY_TYPE.info}</Text>
        <Text style={styles.message} numberOfLines={3}>
          {toast.message}
        </Text>
        <TouchableOpacity role="button" aria-label="Dismiss message" onPress={onDismiss} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} activeOpacity={0.7}>
          <Text style={styles.close}>✕</Text>
        </TouchableOpacity>
      </GlassPanel>
    </Animated.View>
  );
}

/**
 * Floating toast stack, mounted once at the app root (see App.js) so it
 * sits fixed above every screen regardless of which one is active or how
 * far it's scrolled — bottom-center rather than bottom-right, which on a
 * narrow phone screen (this app's primary target) would otherwise pin
 * toasts awkwardly against one edge instead of reading as centered,
 * glanceable feedback. Auto-dismisses after 3.5s; the ✕ dismisses early.
 */
export default function ToastHost() {
  const [toasts, setToasts] = useState([]);

  useEffect(() => subscribeToasts((toast) => setToasts((prev) => [...prev, toast])), []);

  function dismiss(id) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  if (toasts.length === 0) return null;

  return (
    <View style={styles.host} pointerEvents="box-none">
      <View style={styles.stack} pointerEvents="box-none">
        {toasts.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    paddingHorizontal: 20,
    paddingBottom: 28,
    zIndex: 9999,
    elevation: 9999,
  },
  stack: { width: "100%", maxWidth: 420, alignItems: "stretch" },
  toast: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 14,
    gap: 10,
  },
  icon: { fontSize: 16, fontWeight: "800" },
  message: { flex: 1, color: colors.textPrimary, fontSize: 13.5 },
  close: { color: colors.textMuted, fontSize: 15, fontWeight: "700", paddingHorizontal: 2 },
});
