import { useEffect, useRef, useState } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  View,
  type KeyboardEvent,
  type LayoutChangeEvent,
} from "react-native";
import { useTheme } from "@/lib/ThemeContext";

interface KeyboardAvoidingScreenProps {
  children: React.ReactNode;
  /**
   * Space above this view that its layout doesn't account for, such as the
   * gap above a modal sheet. Our headers sit in the same parent as the screen,
   * so the layout already includes them: don't add the header height.
   */
  topOffset?: number;
}

/**
 * Full-screen wrapper that keeps its content above the keyboard, painted in the
 * theme background so no light strip can show between the two.
 *
 * On iOS this replaces KeyboardAvoidingView, which only listens to
 * keyboardWillShow. Moving from a keypad with an accessory bar (see
 * KeyboardDoneTextInput) to a normal keyboard first reports a height that still
 * includes the bar, so the settled frame has to be read as well.
 */
export function KeyboardAvoidingScreen({ children, topOffset = 0 }: KeyboardAvoidingScreenProps) {
  const { theme } = useTheme();
  const style = { flex: 1, backgroundColor: theme.background };

  if (Platform.OS !== "ios") {
    return (
      <KeyboardAvoidingView style={style} behavior="height">
        {children}
      </KeyboardAvoidingView>
    );
  }
  return (
    <IosKeyboardPadding style={style} topOffset={topOffset}>
      {children}
    </IosKeyboardPadding>
  );
}

function IosKeyboardPadding({
  children,
  style,
  topOffset,
}: {
  children: React.ReactNode;
  style: { flex: number; backgroundColor: string };
  topOffset: number;
}) {
  const [viewBottom, setViewBottom] = useState(0);
  /** Top edge of the keyboard on screen, or null while it is closed. */
  const [keyboardTop, setKeyboardTop] = useState<number | null>(null);
  const keyboardTopRef = useRef<number | null>(null);

  useEffect(() => {
    const update = (next: number | null, duration: number) => {
      if (keyboardTopRef.current === next) return;
      keyboardTopRef.current = next;
      if (duration > 0) {
        LayoutAnimation.configureNext({
          duration,
          update: { duration, type: LayoutAnimation.Types.keyboard },
        });
      }
      setKeyboardTop(next);
    };
    // With Prefer Cross-Fade Transitions on, iOS reports 0 for a closing keyboard.
    const topOf = (e: KeyboardEvent) => e.endCoordinates.screenY || null;
    // Settled frames only correct an open keyboard. Floating and split iPad
    // keyboards send them too, after keyboardWillHide, and cover nothing.
    const settle = (e: KeyboardEvent) => {
      if (keyboardTopRef.current !== null) update(topOf(e), 0);
    };

    const subs = [
      Keyboard.addListener("keyboardWillShow", (e) => update(topOf(e), e.duration)),
      Keyboard.addListener("keyboardDidShow", settle),
      Keyboard.addListener("keyboardDidChangeFrame", settle),
      Keyboard.addListener("keyboardWillHide", (e) => update(null, e.duration)),
    ];
    return () => subs.forEach((s) => s.remove());
  }, []);

  const onLayout = (e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    setViewBottom(y + height);
  };

  const paddingBottom =
    keyboardTop === null ? 0 : Math.max(0, viewBottom + topOffset - keyboardTop);

  return (
    <View style={[style, { paddingBottom }]} onLayout={onLayout}>
      {children}
    </View>
  );
}
