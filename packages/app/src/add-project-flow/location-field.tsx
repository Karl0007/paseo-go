import { useCallback, useState } from "react";
import { withUnistyles } from "react-native-unistyles";
import HardDrive from "lucide-react-native/icons/hard-drive";
import { FieldTrigger } from "@/screens/new-workspace/form/field-trigger";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { shortenPath } from "@/utils/shorten-path";
import { DirectoryBrowserSheet } from "./directory-browser-sheet";

const ThemedHardDrive = withUnistyles(HardDrive);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const locationIcon = <ThemedHardDrive size={ICON_SIZE.md} uniProps={mutedColor} />;

interface LocationFieldProps {
  hostId: string | null;
  /** The parent directory the project goes into. */
  location: string;
  /** Where the project ends up, shown on the field so the user rarely needs to open it. */
  destination: string;
  recommendedPaths: string[];
  onChange: (location: string) => void;
  disabled: boolean;
  testID: string;
}

/** Picks the parent directory for a new/cloned project using an interactive folder browser. */
export function LocationField({
  hostId,
  location,
  destination,
  recommendedPaths,
  onChange,
  disabled,
  testID,
}: LocationFieldProps) {
  const [open, setOpen] = useState(false);
  const handleOpen = useCallback(() => setOpen(true), []);
  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <>
      <FieldTrigger
        variant="field"
        label="Location"
        accessibilityLabel="Project location"
        icon={locationIcon}
        value={shortenPath(destination)}
        onPress={handleOpen}
        disabled={disabled}
        testID={testID}
      />
      <DirectoryBrowserSheet
        visible={open}
        hostId={hostId}
        initialPath={location}
        recommendedPaths={recommendedPaths}
        title="Select location"
        confirmLabel="Use this folder"
        onSelect={onChange}
        onClose={handleClose}
        testID="add-project-flow-location-browser"
      />
    </>
  );
}
