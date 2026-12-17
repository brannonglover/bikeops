import { useId } from "react";
import {
  InputAccessoryView,
  Keyboard,
  Platform,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputProps,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { spacing } from "@/lib/theme";
import { useTheme } from "@/lib/ThemeContext";

/** iOS keypads with no return key, so nothing on them closes the keyboard. */
const KEYPADS_WITHOUT_RETURN = new Set<TextInputProps["keyboardType"]>([
  "number-pad",
  "decimal-pad",
  "numeric",
  "phone-pad",
]);

/**
 * A TextInput that, on iOS, puts a checkmark bar above number and phone
 * keypads so the keyboard can be closed. A caller's own
 * inputAccessoryViewID takes precedence.
 */
export function KeyboardDoneTextInput(props: TextInputProps) {
  const { theme } = useTheme();
  const nativeID = `keyboard-done-${useId()}`;
  const showBar =
    Platform.OS === "ios" &&
    !props.inputAccessoryViewID &&
    KEYPADS_WITHOUT_RETURN.has(props.keyboardType);

  if (!showBar) return <TextInput {...props} />;

  return (
    <>
      <TextInput {...props} inputAccessoryViewID={nativeID} />
      <InputAccessoryView nativeID={nativeID}>
        <View
          style={[
            styles.bar,
            { backgroundColor: theme.surface, borderTopColor: theme.surfaceBorder },
          ]}
        >
          <TouchableOpacity
            onPress={Keyboard.dismiss}
            accessibilityRole="button"
            accessibilityLabel="Done"
            hitSlop={8}
            style={[styles.done, { backgroundColor: theme.placeholderBg }]}
          >
            <Ionicons name="checkmark" size={22} color={theme.text} />
          </TouchableOpacity>
        </View>
      </InputAccessoryView>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[1.5],
    borderTopWidth: 1,
  },
  done: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
});
