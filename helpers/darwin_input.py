#!/usr/bin/env python3
"""macOS computer-use helper. Reads one JSON command from stdin and writes JSON to stdout."""

from __future__ import annotations

import ctypes
import json
import sys
import time

CG = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
CF = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")

kCGHIDEventTap = 0
kCGEventLeftMouseDown = 1
kCGEventLeftMouseUp = 2
kCGEventRightMouseDown = 3
kCGEventRightMouseUp = 4
kCGEventMouseMoved = 5
kCGEventLeftMouseDragged = 6
kCGEventRightMouseDragged = 7
kCGEventOtherMouseDown = 25
kCGEventOtherMouseUp = 26
kCGEventOtherMouseDragged = 27
kCGMouseButtonLeft = 0
kCGMouseButtonRight = 1
kCGMouseButtonCenter = 2
kCGMouseEventClickState = 1
kCGScrollEventUnitLine = 1
kCGEventFlagMaskShift = 1 << 17
kCGEventFlagMaskControl = 1 << 18
kCGEventFlagMaskAlternate = 1 << 19
kCGEventFlagMaskCommand = 1 << 20

KEY_CODES = {
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24, "=": 24, "9": 25, "7": 26,
    "minus": 27, "-": 27, "8": 28, "0": 29, "rightbracket": 30, "]": 30, "o": 31,
    "u": 32, "leftbracket": 33, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
    "l": 37, "j": 38, "quote": 39, "'": 39, "k": 40, "semicolon": 41, ";": 41,
    "backslash": 42, "\\": 42, "comma": 43, ",": 43, "slash": 44, "/": 44, "n": 45,
    "m": 46, "period": 47, ".": 47, "tab": 48, "space": 49, "grave": 50, "`": 50,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "command": 55, "cmd": 55,
    "shift": 56, "capslock": 57, "option": 58, "alt": 58, "control": 59, "ctrl": 59,
    "rightshift": 60, "rightoption": 61, "rightcontrol": 62, "fn": 63, "f17": 64,
    "volumeup": 72, "volumedown": 73, "mute": 74, "f18": 79, "f19": 80, "f20": 90,
    "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
    "f13": 105, "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
    "help": 114, "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118,
    "end": 119, "f2": 120, "pagedown": 121, "f1": 122, "left": 123, "right": 124,
    "down": 125, "up": 126,
}

MODIFIER_FLAGS = {
    "shift": kCGEventFlagMaskShift,
    "control": kCGEventFlagMaskControl,
    "ctrl": kCGEventFlagMaskControl,
    "option": kCGEventFlagMaskAlternate,
    "alt": kCGEventFlagMaskAlternate,
    "command": kCGEventFlagMaskCommand,
    "cmd": kCGEventFlagMaskCommand,
    "meta": kCGEventFlagMaskCommand,
}


class CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]


class CGRect(ctypes.Structure):
    _fields_ = [("origin", CGPoint), ("size", CGSize)]


CG.CGMainDisplayID.restype = ctypes.c_uint32
CG.CGDisplayCopyDisplayMode.argtypes = [ctypes.c_uint32]
CG.CGDisplayCopyDisplayMode.restype = ctypes.c_void_p
CG.CGDisplayModeGetPixelWidth.argtypes = [ctypes.c_void_p]
CG.CGDisplayModeGetPixelWidth.restype = ctypes.c_size_t
CG.CGDisplayModeGetPixelHeight.argtypes = [ctypes.c_void_p]
CG.CGDisplayModeGetPixelHeight.restype = ctypes.c_size_t
CG.CGDisplayBounds.argtypes = [ctypes.c_uint32]
CG.CGDisplayBounds.restype = CGRect
CG.CGEventCreate.argtypes = [ctypes.c_void_p]
CG.CGEventCreate.restype = ctypes.c_void_p
CG.CGEventGetLocation.argtypes = [ctypes.c_void_p]
CG.CGEventGetLocation.restype = CGPoint
CG.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
CG.CGEventCreateMouseEvent.restype = ctypes.c_void_p
CG.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
CG.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
CG.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p
CG.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
CG.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
CG.CGEventKeyboardSetUnicodeString.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p]
CG.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
CF.CFRelease.argtypes = [ctypes.c_void_p]


def release(event: int | None) -> None:
    if event:
        CF.CFRelease(event)


def require_event(event: int | None, kind: str) -> int:
    if not event:
        raise RuntimeError(f"Failed to create {kind} event. Grant Accessibility permission.")
    return event


def cursor_point() -> CGPoint:
    event = CG.CGEventCreate(None)
    try:
        return CG.CGEventGetLocation(event)
    finally:
        release(event)


def display_info() -> dict:
    display_id = CG.CGMainDisplayID()
    bounds = CG.CGDisplayBounds(display_id)
    cursor = cursor_point()
    point_width = float(bounds.size.width)
    point_height = float(bounds.size.height)
    mode = CG.CGDisplayCopyDisplayMode(display_id)
    try:
        pixel_width = int(CG.CGDisplayModeGetPixelWidth(mode)) if mode else int(point_width)
        pixel_height = int(CG.CGDisplayModeGetPixelHeight(mode)) if mode else int(point_height)
    finally:
        release(mode)
    scale = pixel_width / point_width if point_width else 1.0
    return {
        "pixelWidth": pixel_width,
        "pixelHeight": pixel_height,
        "pointWidth": point_width,
        "pointHeight": point_height,
        "scale": scale,
        "originX": float(bounds.origin.x),
        "originY": float(bounds.origin.y),
        "cursor": {"x": float(cursor.x), "y": float(cursor.y)},
    }


def post_mouse(event_type: int, x: float, y: float, button: int, click_count: int = 1) -> None:
    event = require_event(
        CG.CGEventCreateMouseEvent(None, event_type, CGPoint(x, y), button),
        "mouse",
    )
    try:
        CG.CGEventSetIntegerValueField(event, kCGMouseEventClickState, click_count)
        CG.CGEventPost(kCGHIDEventTap, event)
    finally:
        release(event)


def button_ids(button: str) -> tuple[int, int, int, int]:
    if button == "right":
        return kCGMouseButtonRight, kCGEventRightMouseDown, kCGEventRightMouseUp, kCGEventRightMouseDragged
    if button == "middle":
        return kCGMouseButtonCenter, kCGEventOtherMouseDown, kCGEventOtherMouseUp, kCGEventOtherMouseDragged
    return kCGMouseButtonLeft, kCGEventLeftMouseDown, kCGEventLeftMouseUp, kCGEventLeftMouseDragged


def move(x: float, y: float) -> None:
    post_mouse(kCGEventMouseMoved, x, y, kCGMouseButtonLeft)


def click(x: float, y: float, button: str, click_count: int) -> None:
    mouse_button, down, up, _drag = button_ids(button)
    move(x, y)
    time.sleep(0.02)
    for index in range(click_count):
        post_mouse(down, x, y, mouse_button, index + 1)
        post_mouse(up, x, y, mouse_button, index + 1)
        time.sleep(0.03)


def drag(from_x: float, from_y: float, to_x: float, to_y: float, button: str) -> None:
    mouse_button, down, up, dragged = button_ids(button)
    move(from_x, from_y)
    time.sleep(0.02)
    post_mouse(down, from_x, from_y, mouse_button, 1)
    steps = 12
    for step in range(1, steps + 1):
        x = from_x + (to_x - from_x) * step / steps
        y = from_y + (to_y - from_y) * step / steps
        post_mouse(dragged, x, y, mouse_button, 1)
        time.sleep(0.01)
    post_mouse(up, to_x, to_y, mouse_button, 1)


def scroll(x: float, y: float, delta_x: int, delta_y: int) -> None:
    move(x, y)
    event = require_event(
        CG.CGEventCreateScrollWheelEvent(None, kCGScrollEventUnitLine, 2, int(delta_y), int(delta_x)),
        "scroll",
    )
    try:
        CG.CGEventPost(kCGHIDEventTap, event)
    finally:
        release(event)


def modifier_flags(modifiers: list[str]) -> int:
    flags = 0
    for modifier in modifiers:
        flag = MODIFIER_FLAGS.get(modifier.lower())
        if flag is None:
            raise RuntimeError(f"Unknown modifier: {modifier}")
        flags |= flag
    return flags


def post_key(key_code: int, down: bool, flags: int) -> None:
    event = require_event(CG.CGEventCreateKeyboardEvent(None, key_code, down), "keyboard")
    try:
        if flags:
            CG.CGEventSetFlags(event, flags)
        CG.CGEventPost(kCGHIDEventTap, event)
    finally:
        release(event)


def type_text(text: str) -> None:
    for char in text:
        utf16 = char.encode("utf-16-le")
        units = (ctypes.c_uint16 * (len(utf16) // 2)).from_buffer_copy(utf16)
        for down in (True, False):
            event = require_event(CG.CGEventCreateKeyboardEvent(None, 0, down), "keyboard")
            try:
                CG.CGEventKeyboardSetUnicodeString(event, len(units), units)
                CG.CGEventPost(kCGHIDEventTap, event)
            finally:
                release(event)
        time.sleep(0.005)


def press_key(key: str, modifiers: list[str]) -> None:
    key_code = KEY_CODES.get(key.lower())
    if key_code is None:
        if len(key) == 1:
            type_text(key)
            return
        raise RuntimeError(f"Unknown key: {key}")
    flags = modifier_flags(modifiers)
    post_key(key_code, True, flags)
    post_key(key_code, False, flags)


def ok_with_cursor() -> dict:
    return {"ok": True, "cursor": display_info()["cursor"]}


def main() -> None:
    command = json.load(sys.stdin)
    op = command.get("op")
    if op == "display":
        result = display_info()
    elif op == "type":
        type_text(str(command.get("text", "")))
        result = {"ok": True}
    elif op == "key":
        press_key(str(command["key"]), list(command.get("modifiers") or []))
        result = {"ok": True}
    else:
        if op == "move":
            move(float(command["x"]), float(command["y"]))
        elif op == "click":
            click(
                float(command["x"]),
                float(command["y"]),
                command.get("button", "left"),
                int(command.get("clickCount", 1)),
            )
        elif op == "drag":
            drag(
                float(command["fromX"]),
                float(command["fromY"]),
                float(command["toX"]),
                float(command["toY"]),
                command.get("button", "left"),
            )
        elif op == "scroll":
            scroll(
                float(command["x"]),
                float(command["y"]),
                int(command.get("deltaX", 0)),
                int(command.get("deltaY", 0)),
            )
        else:
            raise RuntimeError(f"Unknown op: {op}")
        result = ok_with_cursor()
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # noqa: BLE001
        json.dump({"error": str(error)}, sys.stdout)
        sys.exit(1)
