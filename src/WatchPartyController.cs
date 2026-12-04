using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WatchParty;

[ApiController]
[Route("WatchParty")]
[Authorize]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class WatchPartyController(RoomStore rooms, ILibraryManager library, IUserManager users) : ControllerBase
{
    [HttpGet]
    [AllowAnonymous]
    public IActionResult Page()
    {
        if (Request.Path.Value?.EndsWith('/') != true)
        {
            return LocalRedirect(Request.PathBase.Add(Request.Path) + "/");
        }

        Response.Headers.ContentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; "
            + "connect-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; "
            + "base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
        Response.Headers["Referrer-Policy"] = "no-referrer";
        return Asset("index.html", "text/html; charset=utf-8");
    }

    [HttpGet("{name}")]
    [AllowAnonymous]
    public IActionResult StaticAsset(string name) => name switch
    {
        "app.js" or "player.js" or "hls.min.js" or "inject.js" => Asset(name, "text/javascript; charset=utf-8"),
        "app.css" => Asset(name, "text/css; charset=utf-8"),
        "hls-license.txt" => Asset(name, "text/plain; charset=utf-8"),
        _ => NotFound()
    };

    [HttpPost("Rooms")]
    public ActionResult<RoomState> Create(CreateRoom request)
    {
        var session = Session();
        if (session is null)
        {
            return Forbid();
        }

        var video = PlayableVideo(request.ItemId);
        if (video?.RunTimeTicks is not > 0)
        {
            return NotFound();
        }

        var duration = TimeSpan.FromTicks(video.RunTimeTicks.Value).TotalSeconds;
        var state = rooms.Create(video.Id, video.Name, duration, UserId(), session);
        return state is null ? StatusCode(StatusCodes.Status429TooManyRequests) : Ok(state);
    }

    [HttpGet("Rooms/{code}")]
    public ActionResult<RoomState> Read(string code)
    {
        var session = Session();
        if (session is null)
        {
            return Forbid();
        }

        var room = rooms.Find(code);
        if (room is null)
        {
            return NotFound();
        }

        if (PlayableVideo(room.ItemId) is null)
        {
            return Forbid();
        }

        var state = rooms.Read(code, session);
        return state is null ? NotFound() : Ok(state);
    }

    [HttpPost("Rooms/{code}/Playback")]
    public ActionResult<RoomState> Update(string code, PlaybackUpdate request)
    {
        var session = Session();
        if (session is null)
        {
            return Forbid();
        }

        var room = rooms.Find(code);
        if (room is null)
        {
            return NotFound();
        }

        if (room.HostSession != session || PlayableVideo(room.ItemId) is null)
        {
            return Forbid();
        }

        PlaybackCommand? command = request.Command switch
        {
            "play" => PlaybackCommand.Play,
            "pause" => PlaybackCommand.Pause,
            "stop" => PlaybackCommand.Stop,
            "seek" when request.Position is double position && double.IsFinite(position) => PlaybackCommand.Seek,
            _ => null
        };
        if (command is null)
        {
            return BadRequest();
        }

        var state = rooms.Update(code, session, command.Value, request.Position ?? 0);
        return state is null ? NotFound() : Ok(state);
    }

    [HttpDelete("Rooms/{code}")]
    public IActionResult Close(string code)
    {
        var session = Session();
        if (session is null)
        {
            return Forbid();
        }

        var room = rooms.Find(code);
        if (room is null)
        {
            return NotFound();
        }

        if (room.HostSession != session)
        {
            return Forbid();
        }

        return rooms.Close(code, session) ? NoContent() : NotFound();
    }

    // Jellyfin.Api is part of the server and is not distributed as a plugin SDK package.
    private Guid UserId()
        => Guid.TryParse(User.FindFirstValue("Jellyfin-UserId"), out var id) ? id : Guid.Empty;

    private string? Session()
    {
        var token = User.FindFirstValue("Jellyfin-Token");
        return UserId() != Guid.Empty && !string.IsNullOrEmpty(token)
            ? Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)))
            : null;
    }

    private Video? PlayableVideo(Guid id)
    {
        var user = users.GetUserById(UserId());
        return user is not null && user.HasPermission(PermissionKind.EnableMediaPlayback)
            ? library.GetItemById<Video>(id, user)
            : null;
    }

    private FileStreamResult Asset(string name, string contentType)
    {
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        var stream = typeof(Plugin).Assembly.GetManifestResourceStream("WatchParty." + name)!;
        return File(stream, contentType);
    }
}

public sealed record CreateRoom(Guid ItemId);
public sealed record PlaybackUpdate(string Command, double? Position);
