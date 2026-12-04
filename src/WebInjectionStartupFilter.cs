using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.WatchParty;

public sealed class WebInjectionStartupFilter : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, nextMiddleware) =>
        {
            if (!IsWebIndexRequest(context.Request))
            {
                await nextMiddleware().ConfigureAwait(false);
                return;
            }

            // Ensure downstream static/compression middleware returns plain UTF-8 HTML, not a 304 or gzip stream.
            context.Request.Headers.Remove("Accept-Encoding");
            context.Request.Headers.Remove("If-None-Match");
            context.Request.Headers.Remove("If-Modified-Since");

            var originalBody = context.Response.Body;
            await using var buffer = new MemoryStream();
            context.Response.Body = buffer;

            try
            {
                await nextMiddleware().ConfigureAwait(false);

                buffer.Position = 0;
                if (context.Response.StatusCode == StatusCodes.Status200OK
                    && context.Response.ContentType?.StartsWith("text/html", StringComparison.OrdinalIgnoreCase) == true)
                {
                    using var reader = new StreamReader(buffer, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, leaveOpen: true);
                    var html = await reader.ReadToEndAsync().ConfigureAwait(false);
                    var prefix = ResolvePathPrefix(context.Request);
                    var tag = $"<script defer src=\"{prefix}/WatchParty/inject.js\"></script>";

                    if (!html.Contains(tag, StringComparison.Ordinal))
                    {
                        var bodyClose = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
                        html = bodyClose >= 0
                            ? html.Insert(bodyClose, tag)
                            : html + tag;
                    }

                    var bytes = Encoding.UTF8.GetBytes(html);
                    context.Response.Headers.CacheControl = "no-cache";
                    context.Response.ContentLength = bytes.Length;
                    context.Response.Body = originalBody;
                    await originalBody.WriteAsync(bytes).ConfigureAwait(false);
                    return;
                }

                context.Response.Body = originalBody;
                await buffer.CopyToAsync(originalBody).ConfigureAwait(false);
            }
            finally
            {
                context.Response.Body = originalBody;
            }
        });

        next(app);
    };

    private static string ResolvePathPrefix(HttpRequest request)
    {
        if (request.PathBase.HasValue)
        {
            return request.PathBase.Value.TrimEnd('/');
        }

        var path = request.Path.Value ?? string.Empty;
        var webIndex = path.LastIndexOf("/web", StringComparison.OrdinalIgnoreCase);
        return webIndex > 0 ? path[..webIndex] : string.Empty;
    }

    private static bool IsWebIndexRequest(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return false;
        }

        var path = request.Path.Value;
        return path is not null && (
            path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase) ||
            path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) ||
            path.EndsWith("/web", StringComparison.OrdinalIgnoreCase) ||
            path.Equals("/index.html", StringComparison.OrdinalIgnoreCase));
    }
}
