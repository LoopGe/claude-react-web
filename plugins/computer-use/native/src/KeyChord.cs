using System;
using System.Collections.Generic;
using System.Globalization;

namespace Crw.Cua
{
    internal struct ResolvedKey
    {
        public ushort Vk;
        public bool Extended;
        public bool NeedsShift;
        public bool NeedsControl;
        public bool NeedsAlt;
    }

    internal sealed class KeyChord
    {
        public const ushort VkShift = 0x10;
        public const ushort VkControl = 0x11;
        public const ushort VkMenu = 0x12;
        public const ushort VkLWin = 0x5B;

        public readonly List<ushort> ModifierVks = new List<ushort>();
        public ushort KeyVk;
        public bool KeyExtended;

        public static KeyChord Parse(string chord)
        {
            if (string.IsNullOrEmpty(chord) || chord.Trim().Length == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "chord is required");
            string[] parts = chord.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
            var result = new KeyChord();
            bool keySet = false;
            foreach (string raw in parts)
            {
                string token = raw.Trim().ToLowerInvariant();
                if (token.Length == 0) continue;
                ushort modifierVk;
                if (TryModifier(token, out modifierVk))
                {
                    if (!result.ModifierVks.Contains(modifierVk)) result.ModifierVks.Add(modifierVk);
                    continue;
                }
                if (keySet)
                    throw new NativeFailure("INVALID_ARGUMENT", "A key chord may contain only one non-modifier key");
                ResolvedKey resolved = ResolveKey(token);
                result.KeyVk = resolved.Vk;
                result.KeyExtended = resolved.Extended;
                if (resolved.NeedsShift && !result.ModifierVks.Contains(VkShift)) result.ModifierVks.Add(VkShift);
                if (resolved.NeedsControl && !result.ModifierVks.Contains(VkControl)) result.ModifierVks.Add(VkControl);
                if (resolved.NeedsAlt && !result.ModifierVks.Contains(VkMenu)) result.ModifierVks.Add(VkMenu);
                keySet = true;
            }
            if (!keySet) throw new NativeFailure("INVALID_ARGUMENT", "A key chord needs a non-modifier key");
            return result;
        }

        public static List<ushort> ParseModifiers(IEnumerable<string> modifiers)
        {
            var result = new List<ushort>();
            if (modifiers == null) return result;
            foreach (string raw in modifiers)
            {
                if (raw == null) continue;
                string[] parts = raw.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
                foreach (string part in parts)
                {
                    string token = part.Trim().ToLowerInvariant();
                    if (token.Length == 0) continue;
                    ushort vk;
                    if (!TryModifier(token, out vk))
                        throw new NativeFailure("INVALID_ARGUMENT", "Unknown modifier: " + token);
                    if (!result.Contains(vk)) result.Add(vk);
                }
            }
            return result;
        }

        public static bool TryModifier(string token, out ushort vk)
        {
            switch (token.Trim().ToLowerInvariant())
            {
                case "ctrl":
                case "control": vk = VkControl; return true;
                case "shift": vk = VkShift; return true;
                case "alt": vk = VkMenu; return true;
                case "win":
                case "windows":
                case "meta": vk = VkLWin; return true;
                default: vk = 0; return false;
            }
        }

        public static ResolvedKey ResolveKey(string token)
        {
            string key = token.Trim().ToLowerInvariant();
            switch (key)
            {
                case "enter":
                case "return": return Named(0x0D, false);
                case "tab": return Named(0x09, false);
                case "escape":
                case "esc": return Named(0x1B, false);
                case "space": return Named(0x20, false);
                case "backspace":
                case "back": return Named(0x08, false);
                case "delete":
                case "del": return Named(0x2E, true);
                case "insert":
                case "ins": return Named(0x2D, true);
                case "home": return Named(0x24, true);
                case "end": return Named(0x23, true);
                case "pageup":
                case "prior": return Named(0x21, true);
                case "pagedown":
                case "next": return Named(0x22, true);
                case "left":
                case "arrowleft": return Named(0x25, true);
                case "up":
                case "arrowup": return Named(0x26, true);
                case "right":
                case "arrowright": return Named(0x27, true);
                case "down":
                case "arrowdown": return Named(0x28, true);
                case "capslock": return Named(0x14, false);
                case "numlock": return Named(0x90, true);
                case "scrolllock":
                case "scroll": return Named(0x91, false);
                case "printscreen": return Named(0x2C, true);
                case "pause": return Named(0x13, false);
                case "apps":
                case "menu": return Named(0x5D, true);
                case "plus": return ResolveCharacter('+');
                case "equal": return ResolveCharacter('=');
                case "comma": return ResolveCharacter(',');
                case "minus": return ResolveCharacter('-');
                case "period": return ResolveCharacter('.');
                case "slash": return ResolveCharacter('/');
                case "backtick":
                case "grave": return ResolveCharacter('`');
                case "bracketleft":
                case "openbracket": return ResolveCharacter('[');
                case "backslash": return ResolveCharacter('\\');
                case "bracketright":
                case "closebracket": return ResolveCharacter(']');
                case "quote": return ResolveCharacter('\'');
                case "semicolon": return ResolveCharacter(';');
            }
            if (key.Length >= 2 && key[0] == 'f')
            {
                int number;
                if (int.TryParse(key.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out number) &&
                    number >= 1 && number <= 24)
                    return Named((ushort)(0x70 + number - 1), false);
            }
            if (key.Length == 1) return ResolveCharacter(key[0]);
            throw new NativeFailure("UNSUPPORTED", "Unknown key name: " + token + "; use typeText for arbitrary text");
        }

        private static ResolvedKey ResolveCharacter(char character)
        {
            short scan = NativeMethods.VkKeyScanW(character);
            if (scan == -1)
                throw new NativeFailure("UNSUPPORTED", "No key produces '" + character + "' on the current keyboard layout");
            int vk = scan & 0xFF;
            if (vk == 0 || vk == 0xFF)
                throw new NativeFailure("UNSUPPORTED", "No key produces '" + character + "' on the current keyboard layout");
            int state = (scan >> 8) & 0xFF;
            return new ResolvedKey
            {
                Vk = (ushort)vk,
                Extended = false,
                NeedsShift = (state & 1) != 0,
                NeedsControl = (state & 2) != 0,
                NeedsAlt = (state & 4) != 0
            };
        }

        private static ResolvedKey Named(ushort vk, bool extended)
        {
            return new ResolvedKey { Vk = vk, Extended = extended };
        }
    }
}