import React from "react";
import { Modal, View, Text, ScrollView, Pressable, StyleSheet } from "react-native";
import GlassPanel from "./GlassPanel";
import GradientButton from "./GradientButton";
import { colors } from "../theme";

function Section({ title, children }) {
  return (
    <View style={styles.section}>
      <Text role="heading" aria-level={2} style={styles.sectionTitle}>{title}</Text>
      <Text style={styles.sectionBody}>{children}</Text>
    </View>
  );
}

/**
 * A full "How to Play" reference, shown as an overlay (not a navigated-to
 * screen) so it can be opened from the Home screen or the Lobby without
 * losing whatever state the player's already in. Read-only, closes on its
 * own "Got it" button or the backdrop.
 */
export default function RulesModal({ visible, onClose }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        {/* Tap outside to close; hidden from screen readers and Tab, which have the button. */}
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} focusable={false} tabIndex={-1} aria-hidden />
        <View style={styles.cardWrap}>
          <GlassPanel style={styles.card} borderColor={colors.sunGold}>
            <Text role="heading" aria-level={1} style={styles.title}>🃏 How to Play</Text>
            <ScrollView role="region" aria-label="How to Play" tabIndex={0} style={styles.scroll} contentContainerStyle={styles.scrollContent}>
              <Section title="The Ante">
                Everyone antes the room's pack amount in chips into the pot when a round starts. Win the
                round, win the pot.
              </Section>
              <Section title="Instant Win">
                Each player is dealt 3 cards. If your hand forms a Royal Sequence (K-Q-J), an
                Ace-2-3 run, or any other 3-in-a-row sequence, you win the pot immediately — no play
                needed. Suits don't count: three of the same suit is not a win. Royal Sequence ranks
                highest, then Ace-2-3, then higher sequences over lower ones. If two players hold the
                same sequence, the higher suit on the top card wins (hearts, spades, diamonds, clubs).
              </Section>
              <Section title="Dealer's Card">
                If the next card off the deck is a Jack or a 6, the dealer wins the pot outright on
                the spot. The hands don't change — everyone antes again (a "recast") and the next
                card is checked the same way, which can repeat.
              </Section>
              <Section title="Matching Phase">
                If nobody's dealt an instant win, play begins: a target card is placed face up.
                Anyone who's holding a card of that same rank can tap it to "knock" it in — matching
                is open to everyone at once, not turn-by-turn, so the fastest tap wins a race. If
                nobody has a match, whoever's turn it is flips the next card from the deck, and the
                turn passes to the next player.
              </Section>
              <Section title="Knocking Your Hand Away">
                Knock in your last card (or your last two, if they already form a matching pair) and
                you win the pot by matching your whole hand away. Knock down to exactly one odd card
                left and the deck refills the target for you automatically. Knock down to two or
                more unmatched cards and you choose one of them to place as the new target yourself.
              </Section>
              <Section title="Free Chips">
                Everyone starts with 50 free virtual chips. If you ever can't cover the ante, you're
                topped back up to 50 for free before the next deal, so nobody gets knocked out. Chips
                are just for fun: they can't be bought, cashed out or swapped for anything.
              </Section>
            </ScrollView>
            <GradientButton onPress={onClose}>Got it</GradientButton>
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
  title: { color: colors.sunGold, fontSize: 19, fontWeight: "800", textAlign: "center", marginBottom: 14 },
  scroll: { marginBottom: 16 },
  scrollContent: { gap: 16, paddingBottom: 4 },
  section: { gap: 4 },
  sectionTitle: { color: colors.aqua, fontSize: 13.5, fontWeight: "700" },
  sectionBody: { color: colors.textSecondary, fontSize: 13, lineHeight: 19 },
});
