using System.Security.Cryptography;

namespace Jellyfin.Plugin.WatchParty;

internal enum PlaybackCommand
{
    Play,
    Pause,
    Seek,
    Stop
}

internal sealed record Viewer(string Id, string Name, DateTimeOffset LastSeen);

internal sealed record Room(
    string Code, Guid HostId, string HostSession, string HostToken, DateTimeOffset ExpiresAt)
{
    internal Guid ItemId { get; set; }
    internal string Title { get; set; } = string.Empty;
    internal double Duration { get; set; }
    internal double Position { get; set; }
    internal long ChangedAt { get; set; }
    internal bool Playing { get; set; }
    internal long Revision { get; set; }
    internal Dictionary<string, Viewer> Viewers { get; } = new(StringComparer.Ordinal);

    internal double PositionAt(TimeProvider clock, long now)
        => Math.Min(Duration, Position + (Playing ? clock.GetElapsedTime(ChangedAt, now).TotalSeconds : 0));
}

public sealed record RoomState(
    string Code, Guid ItemId, string Title, double Duration, bool IsHost,
    bool Playing, double Position, long Revision, DateTimeOffset ExpiresAt,
    IReadOnlyList<string> Viewers);

public sealed class RoomStore(TimeProvider clock)
{
    private static readonly TimeSpan Lifetime = TimeSpan.FromHours(12);
    private static readonly TimeSpan ViewerTimeout = TimeSpan.FromSeconds(5);
    private readonly Dictionary<string, Room> _rooms = new(StringComparer.Ordinal);

    internal RoomState? Create(Guid itemId, string title, double duration, Guid hostId, string hostSession, string hostToken)
    {
        lock (_rooms)
        {
            var now = clock.GetUtcNow();
            foreach (var expired in _rooms.Values.Where(room => room.ExpiresAt <= now).ToArray())
            {
                _rooms.Remove(expired.Code);
            }

            if (_rooms.Count >= 256 || _rooms.Values.Count(room => room.HostId == hostId) >= 4)
            {
                return null;
            }

            var code = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
            var room = new Room(code, hostId, hostSession, hostToken, now + Lifetime)
            {
                ItemId = itemId,
                Title = title,
                Duration = duration
            };
            _rooms.Add(code, room);
            return Snapshot(room, hostSession);
        }
    }

    internal Room? Find(string code)
    {
        lock (_rooms)
        {
            if (!_rooms.TryGetValue(code, out var room))
            {
                return null;
            }

            if (room.ExpiresAt <= clock.GetUtcNow())
            {
                _rooms.Remove(code);
                return null;
            }

            return room;
        }
    }

    internal RoomState? Read(string code, string? session)
    {
        lock (_rooms)
        {
            var room = Find(code);
            return room is null ? null : Snapshot(room, session);
        }
    }

    internal void TouchViewer(string code, string viewerId, string? name)
    {
        if (string.IsNullOrWhiteSpace(viewerId) || viewerId.Length > 64)
        {
            return;
        }

        var cleanName = string.IsNullOrWhiteSpace(name) ? "Guest" : name.Trim();
        if (cleanName.Length > 40)
        {
            cleanName = cleanName[..40];
        }

        lock (_rooms)
        {
            var room = Find(code);
            if (room is null)
            {
                return;
            }

            if (room.Viewers.Count >= 128 && !room.Viewers.ContainsKey(viewerId))
            {
                return;
            }

            room.Viewers[viewerId] = new Viewer(viewerId, cleanName, clock.GetUtcNow());
        }
    }

    internal void RemoveViewer(string code, string viewerId)
    {
        lock (_rooms)
        {
            var room = Find(code);
            room?.Viewers.Remove(viewerId);
        }
    }

    internal RoomState? Update(string code, string session, PlaybackCommand command, double position)
    {
        lock (_rooms)
        {
            var room = Find(code);
            if (room is null || room.HostSession != session)
            {
                return null;
            }

            var now = clock.GetTimestamp();
            var current = room.PositionAt(clock, now);
            room.Position = command switch
            {
                PlaybackCommand.Play when current >= room.Duration => 0,
                PlaybackCommand.Seek => Math.Clamp(position, 0, room.Duration),
                PlaybackCommand.Stop => 0,
                _ => current
            };
            room.Playing = command switch
            {
                PlaybackCommand.Play => true,
                PlaybackCommand.Seek => room.Playing && current < room.Duration && room.Position < room.Duration,
                _ => false
            };
            room.ChangedAt = now;
            room.Revision++;
            return Snapshot(room, session);
        }
    }

    internal RoomState? ChangeMedia(string code, string session, Guid itemId, string title, double duration)
    {
        lock (_rooms)
        {
            var room = Find(code);
            if (room is null || room.HostSession != session)
            {
                return null;
            }

            room.ItemId = itemId;
            room.Title = title;
            room.Duration = duration;
            room.Position = 0;
            room.Playing = false;
            room.ChangedAt = clock.GetTimestamp();
            room.Revision++;
            return Snapshot(room, session);
        }
    }

    internal bool Close(string code, string session)
    {
        lock (_rooms)
        {
            return Find(code)?.HostSession == session && _rooms.Remove(code);
        }
    }

    private RoomState Snapshot(Room room, string? session)
    {
        var nowUtc = clock.GetUtcNow();
        foreach (var stale in room.Viewers.Values.Where(v => v.LastSeen + ViewerTimeout < nowUtc).ToArray())
        {
            room.Viewers.Remove(stale.Id);
        }

        var viewers = room.Viewers.Values
            .OrderBy(v => v.Name, StringComparer.OrdinalIgnoreCase)
            .Select(v => v.Name)
            .ToArray();

        var position = room.PositionAt(clock, clock.GetTimestamp());
        var isHost = !string.IsNullOrEmpty(session) && room.HostSession == session;
        return new RoomState(room.Code, room.ItemId, room.Title, room.Duration, isHost,
            room.Playing && position < room.Duration, position, room.Revision, room.ExpiresAt, viewers);
    }
}
