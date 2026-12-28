using System;
using System.Collections.Generic;
using System.Globalization;

namespace Crw.Cua
{
    internal sealed class SnapshotDiffChange
    {
        public string Field;
        public object From;
        public object To;
    }

    internal sealed class SnapshotDiffUpdated
    {
        public string ElementId;
        public List<SnapshotDiffChange> Changes = new List<SnapshotDiffChange>();
    }

    internal sealed class SnapshotDiffMoved
    {
        public string ElementId;
        public string FromParentId;
        public string ToParentId;
    }

    internal sealed class SnapshotDiffResult
    {
        public List<string> Added = new List<string>();
        public List<SnapshotDiffUpdated> Updated = new List<SnapshotDiffUpdated>();
        public List<string> Removed = new List<string>();
        public List<SnapshotDiffMoved> Moved = new List<SnapshotDiffMoved>();
        public int UnchangedCount;
        public List<object> Serialized = new List<object>();

        public Dictionary<string, object> ToJson(string baselineSnapshotId)
        {
            var added = new List<object>();
            foreach (string id in Added) added.Add(id);
            var removed = new List<object>();
            foreach (string id in Removed) removed.Add(id);
            var updated = new List<object>();
            foreach (SnapshotDiffUpdated entry in Updated)
            {
                var changes = new Dictionary<string, object>(StringComparer.Ordinal);
                foreach (SnapshotDiffChange change in entry.Changes)
                    changes[change.Field] = Json.Map("from", change.From, "to", change.To);
                updated.Add(Json.Map("elementId", entry.ElementId, "changes", changes));
            }
            var moved = new List<object>();
            foreach (SnapshotDiffMoved move in Moved)
                moved.Add(Json.Map(
                    "elementId", move.ElementId,
                    "fromParentId", move.FromParentId,
                    "toParentId", move.ToParentId));
            return Json.Map(
                "baselineSnapshotId", baselineSnapshotId,
                "full", false,
                "added", added,
                "updated", updated,
                "removed", removed,
                "moved", moved,
                "unchangedCount", UnchangedCount);
        }
    }

    // Deterministic snapshot diff for cua_observe show_diff. Elements are
    // matched by UIA RuntimeId first, then by a structural fingerprint (parent
    // + role + automationId + name + className, falling back to the same
    // fingerprint without the parent for moves). Matched elements keep the
    // baseline element id; new elements continue from the highest baseline
    // number; a full observe renumbers from e1 as before.
    internal static class SnapshotDiff
    {
        private static readonly string[] ComparedFields = new string[]
        {
            "role", "name", "value", "automationId", "className", "password",
            "enabled", "focused", "offscreen", "patterns", "bounds"
        };

        public static SnapshotDiffResult Compute(SnapshotRecord baseline, TraversalState current)
        {
            List<SnapshotElement> oldOrder = baseline.Order.Count > 0
                ? baseline.Order
                : new List<SnapshotElement>(baseline.Elements.Values);
            var oldByRuntime = new Dictionary<string, SnapshotElement>(StringComparer.Ordinal);
            var oldByFingerprint = new Dictionary<string, Queue<SnapshotElement>>(StringComparer.Ordinal);
            var oldByGlobalFingerprint = new Dictionary<string, Queue<SnapshotElement>>(StringComparer.Ordinal);
            foreach (SnapshotElement old in oldOrder)
            {
                if (!string.IsNullOrEmpty(old.RuntimeId) && !oldByRuntime.ContainsKey(old.RuntimeId))
                    oldByRuntime[old.RuntimeId] = old;
                Enqueue(oldByFingerprint, Fingerprint(old.ParentId, old), old);
                Enqueue(oldByGlobalFingerprint, GlobalFingerprint(old), old);
            }

            var usedOld = new HashSet<string>(StringComparer.Ordinal);
            var traversalToNew = new Dictionary<string, string>(StringComparer.Ordinal);
            int nextId = NextElementNumber(oldOrder);
            var result = new SnapshotDiffResult();
            int matched = 0;

            foreach (SnapshotElement node in current.Nodes)
            {
                string traversalId = node.ElementId;
                string newParentId = node.ParentId == null
                    ? null
                    : (traversalToNew.ContainsKey(node.ParentId) ? traversalToNew[node.ParentId] : node.ParentId);
                SnapshotElement old = null;
                if (!string.IsNullOrEmpty(node.RuntimeId))
                {
                    SnapshotElement candidate;
                    if (oldByRuntime.TryGetValue(node.RuntimeId, out candidate) && !usedOld.Contains(candidate.ElementId))
                        old = candidate;
                }
                if (old == null)
                    old = DequeueUnused(oldByFingerprint, Fingerprint(newParentId, node), usedOld);
                if (old == null)
                    old = DequeueUnused(oldByGlobalFingerprint, GlobalFingerprint(node), usedOld);

                if (old != null)
                {
                    usedOld.Add(old.ElementId);
                    node.ElementId = old.ElementId;
                    node.ParentId = newParentId;
                    matched++;
                    if (old.ParentId != newParentId)
                    {
                        result.Moved.Add(new SnapshotDiffMoved
                        {
                            ElementId = node.ElementId,
                            FromParentId = old.ParentId,
                            ToParentId = newParentId
                        });
                    }
                    List<SnapshotDiffChange> changes = CompareFields(old, node);
                    if (changes.Count > 0)
                        result.Updated.Add(new SnapshotDiffUpdated { ElementId = node.ElementId, Changes = changes });
                }
                else
                {
                    node.ElementId = "e" + nextId.ToString(CultureInfo.InvariantCulture);
                    nextId++;
                    node.ParentId = newParentId;
                    result.Added.Add(node.ElementId);
                }
                traversalToNew[traversalId] = node.ElementId;
            }

            foreach (SnapshotElement old in oldOrder)
            {
                if (!usedOld.Contains(old.ElementId)) result.Removed.Add(old.ElementId);
            }
            var altered = new HashSet<string>(StringComparer.Ordinal);
            foreach (SnapshotDiffUpdated entry in result.Updated) altered.Add(entry.ElementId);
            foreach (SnapshotDiffMoved move in result.Moved) altered.Add(move.ElementId);
            result.UnchangedCount = Math.Max(0, matched - altered.Count);

            // Rebuild the record under the remapped ids so element operations
            // keep working with the returned snapshotId, and serialize only
            // added/updated nodes for the diff response.
            var outputIds = new HashSet<string>(StringComparer.Ordinal);
            foreach (string id in result.Added) outputIds.Add(id);
            foreach (SnapshotDiffUpdated entry in result.Updated) outputIds.Add(entry.ElementId);
            current.Record.Elements.Clear();
            current.Record.Order.Clear();
            foreach (SnapshotElement node in current.Nodes)
            {
                current.Record.Elements[node.ElementId] = node;
                current.Record.Order.Add(node);
                if (outputIds.Contains(node.ElementId))
                    result.Serialized.Add(AccessibilityService.SerializeNode(node));
            }
            return result;
        }

        public static string Fingerprint(string parentId, SnapshotElement node)
        {
            return (parentId ?? string.Empty) + "\u0001" + GlobalFingerprint(node);
        }

        public static string GlobalFingerprint(SnapshotElement node)
        {
            return (node.Role ?? string.Empty) + "\u0001" + (node.AutomationId ?? string.Empty)
                + "\u0001" + (node.Name ?? string.Empty) + "\u0001" + (node.ClassName ?? string.Empty);
        }

        private static void Enqueue(
            Dictionary<string, Queue<SnapshotElement>> map,
            string key,
            SnapshotElement node)
        {
            Queue<SnapshotElement> queue;
            if (!map.TryGetValue(key, out queue))
            {
                queue = new Queue<SnapshotElement>();
                map[key] = queue;
            }
            queue.Enqueue(node);
        }

        private static SnapshotElement DequeueUnused(
            Dictionary<string, Queue<SnapshotElement>> map,
            string key,
            HashSet<string> usedOld)
        {
            Queue<SnapshotElement> queue;
            if (!map.TryGetValue(key, out queue)) return null;
            while (queue.Count > 0)
            {
                SnapshotElement candidate = queue.Dequeue();
                if (!usedOld.Contains(candidate.ElementId)) return candidate;
            }
            return null;
        }

        private static List<SnapshotDiffChange> CompareFields(SnapshotElement old, SnapshotElement current)
        {
            Dictionary<string, object> oldMap = AccessibilityService.SerializeNode(old);
            Dictionary<string, object> newMap = AccessibilityService.SerializeNode(current);
            var changes = new List<SnapshotDiffChange>();
            foreach (string field in ComparedFields)
            {
                object oldValue;
                object newValue;
                bool hasOld = oldMap.TryGetValue(field, out oldValue);
                bool hasNew = newMap.TryGetValue(field, out newValue);
                if (!hasOld && !hasNew) continue;
                if (hasOld && hasNew && SameValue(oldValue, newValue)) continue;
                changes.Add(new SnapshotDiffChange
                {
                    Field = field,
                    From = hasOld ? oldValue : null,
                    To = hasNew ? newValue : null
                });
            }
            return changes;
        }

        private static bool SameValue(object a, object b)
        {
            if (a == null || b == null) return a == b;
            return string.Equals(Json.Stringify(a), Json.Stringify(b), StringComparison.Ordinal);
        }

        private static int NextElementNumber(List<SnapshotElement> oldOrder)
        {
            int max = 0;
            foreach (SnapshotElement old in oldOrder)
            {
                if (string.IsNullOrEmpty(old.ElementId) || old.ElementId.Length < 2 || old.ElementId[0] != 'e') continue;
                int value;
                if (int.TryParse(old.ElementId.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out value) && value > max)
                    max = value;
            }
            return max + 1;
        }
    }
}
