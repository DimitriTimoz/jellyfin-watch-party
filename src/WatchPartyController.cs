using System.Net.Http.Headers;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;

namespace Jellyfin.Plugin.WatchParty;

[ApiController]
[Route("WatchParty")]
[Authorize]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
public sealed class WatchPartyController(
    RoomStore rooms,
    ILibraryManager library,
    IUserManager users,
    HttpClient http,
    IServer server) : ControllerBase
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
        var token = Token();
        if (session is null || string.IsNullOrEmpty(token))
        {
            return Forbid();
        }

        var video = PlayableVideo(request.ItemId);
        if (video?.RunTimeTicks is not > 0)
        {
            return NotFound();
        }

        var duration = TimeSpan.FromTicks(video.RunTimeTicks.Value).TotalSeconds;
        var state = rooms.Create(video.Id, video.Name, duration, UserId(), session, token);
        return state is null ? StatusCode(StatusCodes.Status429TooManyRequests) : Ok(state);
    }

    [HttpGet("Rooms/{code}")]
    [AllowAnonymous]
    public ActionResult<RoomState> Read(string code, [FromQuery] string? viewerId, [FromQuery] string? name)
    {
        var room = rooms.Find(code);
        if (room is null)
        {
            return NotFound();
        }

        var session = Session();
        if (session != room.HostSession && !string.IsNullOrWhiteSpace(viewerId))
        {
            rooms.TouchViewer(code, viewerId, name);
        }

        var state = rooms.Read(code, session);
        return state is null ? NotFound() : Ok(state);
    }

    [HttpDelete("Rooms/{code}/Viewers/{viewerId}")]
    [AllowAnonymous]
    public IActionResult LeaveViewer(string code, string viewerId)
    {
        rooms.RemoveViewer(code, viewerId);
        return NoContent();
    }

    [HttpPost("Rooms/{code}/PlaybackInfo")]
    [AllowAnonymous]
    public async Task<IActionResult> PlaybackInfoProxy(string code)
    {
        var room = rooms.Find(code);
        if (room is null)
        {
            return NotFound();
        }

        using var reader = new StreamReader(Request.Body, Encoding.UTF8);
        var body = await reader.ReadToEndAsync(HttpContext.RequestAborted).ConfigureAwait(false);
        var target = $"{LocalJellyfinBase()}/Items/{room.ItemId:D}/PlaybackInfo?UserId={room.HostId:D}";

        using var upstream = new HttpRequestMessage(HttpMethod.Post, target)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        };
        upstream.Headers.TryAddWithoutValidation("Authorization", ProxyAuthHeader(room.HostToken, $"watchparty-{Guid.NewGuid():N}"));

        using var response = await http.SendAsync(upstream, HttpCompletionOption.ResponseContentRead, HttpContext.RequestAborted).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            return StatusCode((int)response.StatusCode);
        }

        await using var content = await response.Content.ReadAsStreamAsync(HttpContext.RequestAborted).ConfigureAwait(false);
        var playback = await JsonNode.ParseAsync(content, cancellationToken: HttpContext.RequestAborted).ConfigureAwait(false);
        if (playback?["MediaSources"] is JsonArray sources)
        {
            foreach (var source in sources.OfType<JsonObject>())
            {
                RemovePlaybackToken(source, "TranscodingUrl");
                if (source["MediaStreams"] is JsonArray streams)
                {
                    foreach (var stream in streams.OfType<JsonObject>())
                    {
                        RemovePlaybackToken(stream, "DeliveryUrl");
                    }
                }
            }
        }

        return Ok(playback);
    }

    [HttpGet("Rooms/{code}/Media/{**path}")]
    [AllowAnonymous]
    public async Task MediaProxy(string code, string path)
    {
        var room = rooms.Find(code);
        if (room is null)
        {
            Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        if (!IsAllowedRoomMediaPath(path, room.ItemId))
        {
            Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        var query = QueryHelpers.ParseQuery(Request.QueryString.Value);
        var filtered = QueryHelpers.AddQueryString(
            $"{LocalJellyfinBase()}/{path.TrimStart('/')}",
            query.Where(kv => !IsApiKey(kv.Key))
                 .SelectMany(kv => kv.Value.Select(v => new KeyValuePair<string, string?>(kv.Key, v))));

        using var upstream = new HttpRequestMessage(HttpMethod.Get, filtered);
        upstream.Headers.TryAddWithoutValidation("Authorization", ProxyAuthHeader(room.HostToken));
        if (Request.Headers.TryGetValue("Range", out var range) && RangeHeaderValue.TryParse(range.ToString(), out var parsedRange))
        {
            upstream.Headers.Range = parsedRange;
        }

        using var response = await http.SendAsync(upstream, HttpCompletionOption.ResponseHeadersRead, HttpContext.RequestAborted).ConfigureAwait(false);
        Response.StatusCode = (int)response.StatusCode;
        if (response.Content.Headers.ContentType is { } contentType)
        {
            Response.ContentType = contentType.ToString();
        }

        if (response.Content.Headers.ContentRange is { } contentRange)
        {
            Response.Headers.ContentRange = contentRange.ToString();
        }

        if (response.Headers.AcceptRanges.Count > 0)
        {
            Response.Headers.AcceptRanges = string.Join(", ", response.Headers.AcceptRanges);
        }

        if (response.Content.Headers.ContentLength is { } contentLength)
        {
            Response.ContentLength = contentLength;
        }

        await response.Content.CopyToAsync(Response.Body, HttpContext.RequestAborted).ConfigureAwait(false);
    }

    [HttpPost("Rooms/{code}/Media")]
    public ActionResult<RoomState> ChangeMedia(string code, CreateRoom request)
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

        var video = PlayableVideo(request.ItemId);
        if (video?.RunTimeTicks is not > 0)
        {
            return NotFound();
        }

        var duration = TimeSpan.FromTicks(video.RunTimeTicks.Value).TotalSeconds;
        var state = rooms.ChangeMedia(code, session, video.Id, video.Name, duration);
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

    private string? Token() => User.FindFirstValue("Jellyfin-Token");

    private string? Session()
    {
        var token = Token();
        return UserId() != Guid.Empty && !string.IsNullOrEmpty(token)
            ? Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)))
            : null;
    }

    private string LocalJellyfinBase()
    {
        var scheme = "http";
        var port = HttpContext.Connection.LocalPort;
        var addresses = server.Features.Get<IServerAddressesFeature>()?.Addresses;
        if (addresses is not null)
        {
            foreach (var raw in addresses)
            {
                var normalized = raw
                    .Replace("://*:", "://127.0.0.1:", StringComparison.Ordinal)
                    .Replace("://0.0.0.0:", "://127.0.0.1:", StringComparison.Ordinal)
                    .Replace("://[::]:", "://127.0.0.1:", StringComparison.Ordinal);
                if (Uri.TryCreate(normalized, UriKind.Absolute, out var uri) && (port == 0 || uri.Port == port))
                {
                    scheme = uri.Scheme;
                    port = uri.Port;
                    break;
                }
            }
        }

        var basePath = Request.PathBase.HasValue ? Request.PathBase.Value.TrimEnd('/') : string.Empty;
        return $"{scheme}://127.0.0.1:{port}{basePath}";
    }

    private static string ProxyAuthHeader(string hostToken, string deviceId = "watchparty-proxy")
        => $"MediaBrowser Client=\"Watch Party\", Device=\"Web\", DeviceId=\"{deviceId}\", Version=\"1.0.6\", Token=\"{hostToken}\"";

    private static bool IsApiKey(string name)
        => name.Equals("api_key", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ApiKey", StringComparison.OrdinalIgnoreCase);

    private static void RemovePlaybackToken(JsonObject media, string property)
    {
        if (media[property]?.GetValue<string>() is not { } url)
        {
            return;
        }

        var separator = url.IndexOf('?');
        if (separator < 0)
        {
            return;
        }

        var query = QueryHelpers.ParseQuery(url[separator..]);
        media[property] = QueryHelpers.AddQueryString(url[..separator],
            query.Where(kv => !IsApiKey(kv.Key))
                 .SelectMany(kv => kv.Value.Select(value => new KeyValuePair<string, string?>(kv.Key, value))));
    }

    private static bool IsAllowedRoomMediaPath(string? path, Guid itemId)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Contains("..", StringComparison.Ordinal) || path.Contains('\\', StringComparison.Ordinal))
        {
            return false;
        }

        var trimmed = path.TrimStart('/');
        return trimmed.StartsWith($"Videos/{itemId:N}/", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith($"Videos/{itemId:D}/", StringComparison.OrdinalIgnoreCase);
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
