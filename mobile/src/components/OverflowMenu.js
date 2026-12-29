import React, { useEffect, useState } from "react";
import { View, Text, TouchableOpacity, Pressable, Modal, StyleSheet, Platform } from "react-native";
import GlassPanel from "./GlassPanel";
import { colors } from "../theme";

/**
 * A "⋮" trigger that reveals a small floating menu of actions — dismisses
 * on an outside tap (the modal's own backdrop, same pattern RulesModal/
 * TermsModal already use) or, on web, the Escape key. Positioned as a
 * simple top-right popover since every current use sits in a screen's
 * header corner; a second use elsewhere would want real anchor-measuring
 * instead of this fixed offset.
 */
export default function OverflowMenu({ items }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open || Platform.OS !== "web" || typeof document === "undefined") return undefined;
    function onKeyDown(e) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <>
      <TouchableOpacity
        role="button"
        aria-label="More options"
        aria-expanded={open}
        onPress={() => setOpen(true)}
        activeOpacity={0.7}
        hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
      >
        <Text style={styles.dots}>⋮</Text>
      </TouchableOpacity>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} focusable={false} tabIndex={-1} aria-hidden />
          <View style={styles.menuWrap}>
              <GlassPanel style={styles.menu} borderColor={colors.aquaDim}>
                {items.map((item, i) => (
                  <TouchableOpacity
                    key={i}
                    role="button"
                    onPress={() => {
                      setOpen(false);
                      item.onPress();
                    }}
                    style={[styles.menuItem, i > 0 && styles.menuItemDivider]}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.menuItemText}>{item.label}</Text>
                  </TouchableOpacity>
                ))}
              </GlassPanel>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  dots: { color: colors.textSecondary, fontSize: 22, fontWeight: "800", paddingHorizontal: 4 },
  backdrop: { flex: 1, backgroundColor: "rgba(2,20,18,0.35)" },
  menuWrap: { position: "absolute", top: 56, right: 20, minWidth: 230, zIndex: 30 },
  menu: { paddingVertical: 4 },
  menuItem: { paddingVertical: 12, paddingHorizontal: 16 },
  menuItemDivider: { borderTopWidth: 1, borderTopColor: colors.aquaFaint },
  menuItemText: { color: colors.textPrimary, fontSize: 14.5, fontWeight: "600" },
});
