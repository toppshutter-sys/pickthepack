import React from "react";
import { Modal, View, Text, ScrollView, Pressable, StyleSheet } from "react-native";
import GlassPanel from "./GlassPanel";
import GradientButton from "./GradientButton";
import { colors } from "../theme";

// Bump this whenever the terms below change in substance.
export const TERMS_EFFECTIVE_DATE = "December 29, 2026";

function Section({ title, children }) {
  return (
    <View style={styles.section}>
      <Text role="heading" aria-level={2} style={styles.sectionTitle}>{title}</Text>
      <Text style={styles.sectionBody}>{children}</Text>
    </View>
  );
}

/**
 * Terms of Service, shown as an overlay like RulesModal so it can be opened
 * from the entry gate (before anything else mounts) or the Home screen
 * without losing state. Read-only; closes on its button or the backdrop.
 *
 * Wording deliberately keeps the "software access, never the wagered money"
 * framing from the hosted-subscription scope: scorekeeper vocabulary only
 * (pot, pack, ante, chips), never "winnings", "payout" or "cash out".
 */
export default function TermsModal({ visible, onClose }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        {/* Tap outside to close; hidden from screen readers and Tab, which have the button. */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} focusable={false} tabIndex={-1} aria-hidden />
        <View style={styles.cardWrap}>
          <GlassPanel style={styles.card} borderColor={colors.sunGold}>
            <Text role="heading" aria-level={1} style={styles.title}>📜 Terms of Service</Text>
            <Text style={styles.effective}>Effective {TERMS_EFFECTIVE_DATE}</Text>
            <ScrollView role="region" aria-label="Terms of Service" tabIndex={0} style={styles.scroll} contentContainerStyle={styles.scrollContent}>
              <Section title="1. Agreement">
                Pick the Pack ("the app") is provided by Rosario Stanley / Visionnaire Ent ("we",
                "us"). By entering or using the app you agree to these Terms. If you don't agree,
                don't use the app.
              </Section>
              <Section title="2. You must be 18 or older">
                The app is for adults only. By using it you confirm you are at least 18 years old,
                or the age of majority where you live if that is higher. We do not knowingly allow
                anyone under 18 to use the app.
              </Section>
              <Section title="3. What the app is">
                Pick the Pack is a card game for friends, played for fun with free virtual chips.
                Packs, antes, the pot and your chip count are numbers on a screen only. Chips are
                free and refill for free. They are not money, have no cash value, and cannot be
                bought, sold, cashed out, transferred outside the game or exchanged for anything.
              </Section>
              <Section title="4. No real-money play">
                The app is not for gambling. We don't offer real-money play or prizes, and we don't
                accept, hold, process or keep track of any payment between players. Please don't use
                the app to play for money or anything else of value.
              </Section>
              <Section title="5. Your responsibility for local law">
                Laws about card games differ from place to place. You alone are
                responsible for making sure that how you and your group play is legal where each of
                you is located. Don't use the app anywhere doing so would be unlawful.
              </Section>
              <Section title="6. Fair play">
                Don't cheat, exploit bugs, interfere with other players' games, try to break or
                overload the service, or use the app to harass anyone. Pick a display name that
                isn't offensive and doesn't impersonate someone else. We may remove players or end
                rooms that break these rules.
              </Section>
              <Section title="7. Information we handle">
                We don't ask for accounts, emails, card or bank details. To run a game, the server
                keeps your display name, room code and game state in memory while the room is
                active; this isn't saved after the server restarts. If you turn on turn
                notifications, your browser's push address is stored with your seat so we can
                alert you when it's your turn, and is dropped when you turn notifications off or the room ends. Your
                device may store small preferences (like sound on/off and the name you last played under)
                locally. To stop abuse, the server counts connections and attempts by internet (IP)
                address, and when it blocks something, such as too many attempts to join, it writes the
                address, the time and sometimes the room code to its log. Our hosting provider stores
                that log and also sees your internet address when you connect. We don't use analytics, ad trackers or session recording.
              </Section>
              <Section title="8. Intellectual property">
                The app, including its design, artwork, sounds and code, is protected by copyright
                and owned by us. You may use it for personal play. You may not copy, modify,
                redistribute, resell or reverse-engineer it without our written permission.
              </Section>
              <Section title="9. No warranty">
                The app is provided "as is" and "as available". It may be interrupted, slow to wake
                up, or lose an in-progress game. We make no promises that it will be error-free,
                always available, or that any score, pot or chip count it shows is accurate.
              </Section>
              <Section title="10. Limitation of liability">
                To the fullest extent the law allows, we are not liable for any indirect,
                incidental or consequential loss, or for any loss arising from arrangements between
                players. Our total liability to you for
                anything related to the app is limited to the amount you paid us to use it in the
                previous 12 months (which, for a free app, is zero).
              </Section>
              <Section title="11. Changes and ending access">
                We may update the app or these Terms at any time; the effective date above shows
                the latest version, and continuing to use the app means you accept it. We may
                suspend or stop offering the app at any time.
              </Section>
              <Section title="12. Governing law">
                These Terms are governed by the laws of Saint Lucia, and disputes will be handled
                by its courts, except where the law where you live gives you rights that can't be
                waived.
              </Section>
              <Section title="13. Contact">
                Questions about these Terms or the app? Email us at visionnaireent@gmail.com.
              </Section>
            </ScrollView>
            <GradientButton onPress={onClose}>Close</GradientButton>
          </GlassPanel>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(2,20,18,0.72)", alignItems: "center", justifyContent: "center", padding: 20 },
  cardWrap: { width: "100%", maxWidth: 440, maxHeight: "85%" },
  card: { width: "100%", padding: 20, maxHeight: "100%" },
  title: { color: colors.sunGold, fontSize: 19, fontWeight: "800", textAlign: "center", marginBottom: 4 },
  effective: { color: colors.textSecondary, fontSize: 11.5, textAlign: "center", marginBottom: 14 },
  scroll: { marginBottom: 16 },
  scrollContent: { gap: 16, paddingBottom: 4 },
  section: { gap: 4 },
  sectionTitle: { color: colors.aqua, fontSize: 13.5, fontWeight: "700" },
  sectionBody: { color: colors.textSecondary, fontSize: 13, lineHeight: 19 },
});
