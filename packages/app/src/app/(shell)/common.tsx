// 常用 tab 路由屏: 内网网页/控制台 + 快捷指令 + 收藏文件。
// Compact renders CommonScreenBody verbatim; wide split hosts it in the left column
// and renders TabletDetailPlaceholder in the right column.
import { memo, useCallback } from "react";
import { useFocusEffect } from "expo-router/react-navigation";
import { emitSectionFocus } from "@/shell/section-focus";
import { CommonScreenBody } from "@/shell/components/common-screen-body";
import { TabletDetailPlaceholder } from "@/shell/tablet/detail-placeholder";
import { useTabletSplit } from "@/shell/tablet/use-tablet-split";

const CommonBody = memo(CommonScreenBody);

export default function ShellCommonScreen() {
  const split = useTabletSplit();
  useFocusEffect(
    useCallback(() => {
      emitSectionFocus("common");
      return undefined;
    }, []),
  );
  if (split.active) return <TabletDetailPlaceholder section="common" />;
  return <CommonBody />;
}
