import { spawn } from "node:child_process";
import os from "node:os";

function runDetached(command: string, args: string[]): void {
  try {
    const child = spawn(command, args, {
      stdio: "ignore",
      detached: true,
    });
    child.unref();
  } catch {
    // Desktop notification is best-effort.
  }
}

export function notifyDesktop(title: string, body: string): void {
  const platform = os.platform();
  if (platform === "darwin") {
    runDetached("osascript", [
      "-e",
      `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`,
    ]);
    return;
  }
  if (platform === "linux") {
    runDetached("notify-send", [title, body]);
    return;
  }
  if (platform === "win32") {
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$text = $template.GetElementsByTagName('text')",
      `$text.Item(0).AppendChild($template.CreateTextNode(${JSON.stringify(title)})) > $null`,
      `$text.Item(1).AppendChild($template.CreateTextNode(${JSON.stringify(body)})) > $null`,
      "$toast = [Windows.UI.Notifications.ToastNotification]::new($template)",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('multi-platform-connect').Show($toast)",
    ].join("; ");
    runDetached("powershell", ["-NoProfile", "-Command", script]);
  }
}
