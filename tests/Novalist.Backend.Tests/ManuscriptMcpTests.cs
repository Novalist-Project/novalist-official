using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using ModelContextProtocol;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using Nerdbank.Streams;
using Novalist.Backend.Extensions;
using Novalist.Extensions.Mcp;
using Novalist.Sdk.Automation;
using Novalist.Backend.Tests.TestHelpers;
using Novalist.Core.Models;
using Novalist.Core.Services;
using StreamJsonRpc;
using Xunit;

namespace Novalist.Backend.Tests;

[Collection("BackendStatics")]
public sealed class ManuscriptMcpTests : IDisposable
{
    private readonly TempDir _temp = new();
    public void Dispose() => _temp.Dispose();

    [Theory]
    [InlineData("2025-11-25")]
    [InlineData("2026-07-28")]
    public async Task McpClientsDiscoverReadOnlyToolsAndReadOnlyEligibleSavedContent(string protocolVersion)
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await workspace.Projects.CreateChapterAsync("First chapter");
        await workspace.Projects.CreateChapterAsync("Second chapter");
        var scene = await workspace.Projects.CreateSceneAsync(chapter.Guid, "Visible");
        const string prose = "<p>Rose😀 opens the door.</p><p>Next line.</p>";
        await workspace.Projects.WriteSceneContentAsync(chapter, scene, prose);
        var excluded = await workspace.Projects.CreateSceneAsync(chapter.Guid, "Excluded");
        excluded.ExcludeFromExport = true;
        var inactive = await workspace.Projects.CreateSceneAsync(chapter.Guid, "Inactive");
        inactive.Inactive = true;
        var archived = await workspace.Projects.CreateSceneAsync(chapter.Guid, "Archived");
        await workspace.Projects.ArchiveSceneAsync(chapter.Guid, archived.Id);
        var entities = new EntityService(workspace.Projects);
        await entities.SaveCharacterAsync(new CharacterData
        {
            Name = "Rose",
            Sections = [
                new() { Title = "Public", Content = "Grew up in the port." },
                new() { Title = "Hidden", Content = "Section secret", AiHidden = true }
            ]
        });
        await entities.SaveCharacterAsync(new CharacterData { Name = "Private character", Ai = AiInclusion.Never });

        using var gate = new SemaphoreSlim(1, 1);
        using var automation = new ExtensionAutomationService(workspace, gate);
        await using var server = new LocalManuscriptMcp(automation, "test");
        Assert.False(server.Status().Running);
        await server.StartAsync();
        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        await using var client = await ConnectAsync(server.Connection(), protocolVersion, deadline.Token);

        var tools = await client.ListToolsAsync(cancellationToken: deadline.Token);
        Assert.Equal(new[] { "book_info", "list_chapters", "list_scenes", "read_scene", "read_scene_codex" },
            tools.Select(tool => tool.Name).Order(StringComparer.Ordinal));
        Assert.All(tools, tool => Assert.True(tool.ProtocolTool.Annotations?.ReadOnlyHint));
        var book = await CallAsync("book_info");
        Assert.Equal("Book", book.GetProperty("book").GetString());

        var chapters = await CallAsync("list_chapters", new() { ["limit"] = 1 });
        Assert.Equal(chapter.Guid, chapters.GetProperty("items")[0].GetProperty("id").GetString());
        Assert.Equal(1, chapters.GetProperty("nextOffset").GetInt32());
        var scenes = await CallAsync("list_scenes", new() { ["chapterId"] = chapter.Guid });
        Assert.Equal(scene.Id, Assert.Single(scenes.GetProperty("items").EnumerateArray()).GetProperty("id").GetString());
        foreach (var id in new[] { excluded.Id, inactive.Id, archived.Id })
        {
            var hidden = await client.CallToolAsync("read_scene", new Dictionary<string, object?>
            {
                ["chapterId"] = chapter.Guid, ["sceneId"] = id
            }, cancellationToken: deadline.Token);
            Assert.True(hidden.IsError);
        }

        var args = new Dictionary<string, object?> { ["chapterId"] = chapter.Guid, ["sceneId"] = scene.Id, ["limit"] = 5 };
        var firstPage = await CallAsync("read_scene", args);
        Assert.Equal("Rose", firstPage.GetProperty("text").GetString());
        args["offset"] = firstPage.GetProperty("nextOffset").GetInt32();
        args["limit"] = 1;
        var emoji = await CallAsync("read_scene", args);
        Assert.Equal("😀", emoji.GetProperty("text").GetString());
        args["offset"] = emoji.GetProperty("nextOffset").GetInt32();
        args.Remove("limit");
        var lastPage = await CallAsync("read_scene", args);
        Assert.Contains("Next line.", lastPage.GetProperty("text").GetString());
        Assert.Equal(firstPage.GetProperty("contentHash").GetString(), lastPage.GetProperty("contentHash").GetString());

        args.Remove("offset");
        var codex = (await CallAsync("read_scene_codex", args)).GetProperty("text").GetString();
        Assert.Contains("Grew up in the port.", codex);
        Assert.DoesNotContain("Section secret", codex);
        Assert.DoesNotContain("Private character", codex);
        Assert.Equal(prose, await workspace.Projects.ReadSceneContentAsync(chapter, scene));

        async Task<JsonElement> CallAsync(string name, Dictionary<string, object?>? arguments = null)
        {
            var result = await client.CallToolAsync(name, arguments, cancellationToken: deadline.Token);
            Assert.False(result.IsError ?? false, (result.Content.FirstOrDefault() as TextContentBlock)?.Text);
            return Assert.IsType<JsonElement>(result.StructuredContent);
        }
    }

    [Fact]
    public async Task DesktopRpcRevokesConnectionOnDraftSwitchAndRestartUsesANewToken()
    {
        await using var workspace = CreateHost();
        var (serverStream, clientStream) = FullDuplexStream.CreatePair();
        workspace.Attach(serverStream, serverStream);
        var formatter = new SystemTextJsonFormatter();
        formatter.JsonSerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
        using var rpc = new JsonRpc(new HeaderDelimitedMessageHandler(clientStream, clientStream, formatter));
        rpc.StartListening();
        await rpc.InvokeAsync<object>("project/create", _temp.Path, "Novel", "Book");
        var projects = workspace.Workspace.Projects;
        var draft = await projects.CreateDraftAsync("Another draft");

        Assert.Null(await rpc.InvokeAsync<string?>("extensions/webviewMessage", McpExtension.ExtensionId,
            McpExtension.ViewKey, """{"id":1,"action":"status"}"""));
        await InstallExtensionAsync(rpc);

        async Task<ManuscriptMcpConnection> StartAsync()
        {
            var panel = await PanelAsync(rpc, "start");
            Assert.Null(panel.Error);
            Assert.True(panel.Status.Running);
            return Assert.IsType<ManuscriptMcpConnection>(panel.Connection);
        }

        var oldConnection = await StartAsync();
        await projects.ReloadSharedProjectAsync();
        Assert.True((await PanelAsync(rpc, "status")).Status.Running);
        Assert.Equal(oldConnection, (await PanelAsync(rpc, "status")).Connection);
        using var http = new HttpClient { Timeout = TestWait.Deadline, BaseAddress = new Uri(oldConnection.Url) };
        Assert.Equal("127.0.0.1", http.BaseAddress.Host);
        Assert.Equal(HttpStatusCode.Unauthorized, await ProbeAsync(http));
        Assert.Equal(HttpStatusCode.Unauthorized, await ProbeAsync(http, "wrong-token"));
        Assert.Equal(HttpStatusCode.Forbidden, await ProbeAsync(http, oldConnection.Token, origin: "https://untrusted.invalid"));
        Assert.Equal(HttpStatusCode.Forbidden, await ProbeAsync(http, oldConnection.Token, host: "untrusted.invalid"));

        await rpc.InvokeAsync<object>("project/switchDraft", draft.Id);
        Assert.False((await PanelAsync(rpc, "status")).Status.Running);
        await Assert.ThrowsAsync<HttpRequestException>(() => ProbeAsync(http, oldConnection.Token));

        var newConnection = await StartAsync();
        Assert.NotEqual(oldConnection.Token, newConnection.Token);
        using var restarted = new HttpClient { Timeout = TestWait.Deadline, BaseAddress = new Uri(newConnection.Url) };
        Assert.Equal(HttpStatusCode.Unauthorized, await ProbeAsync(restarted, oldConnection.Token));
        Assert.False((await PanelAsync(rpc, "stop")).Status.Running);
        await Assert.ThrowsAsync<HttpRequestException>(() => ProbeAsync(restarted, newConnection.Token));
    }

    [Fact]
    public async Task FailedListenerStartsLeaveNoConnectionAndCanBeRetried()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        using var gate = new SemaphoreSlim(1, 1);
        using var automation = new ExtensionAutomationService(workspace, gate);
        using var server = new LocalManuscriptMcp(automation, "test")
        {
            StartServer = _ => throw new IOException("Listener failed")
        };
        await Assert.ThrowsAsync<IOException>(() => server.StartAsync());
        Assert.False(server.Status().Running);
        Assert.Throws<InvalidOperationException>(() => server.Connection());

        server.StartServer = static app => app.StartAsync();
        var started = await server.StartAsync();
        Assert.Equal(started, await server.StartAsync());
        Assert.True(started.Running);
    }

    [Theory]
    [InlineData("2025-11-25")]
    [InlineData("2026-07-28")]
    public async Task DesktopWriteAccessControlsDiscoveryAndCommitsRecoverableConflictCheckedEdits(string protocolVersion)
    {
        await using var host = CreateHost();
        var (serverStream, clientStream) = FullDuplexStream.CreatePair();
        host.Attach(serverStream, serverStream);
        var formatter = new SystemTextJsonFormatter();
        formatter.JsonSerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
        using var rpc = new JsonRpc(new HeaderDelimitedMessageHandler(clientStream, clientStream, formatter));
        rpc.StartListening();
        await rpc.InvokeAsync<object>("project/create", _temp.Path, "Novel", "Book");
        var projects = host.Workspace.Projects;
        var chapter = await projects.CreateChapterAsync("First chapter");
        var scene = await projects.CreateSceneAsync(chapter.Guid, "Scene");
        const string originalHtml = "<p>Her <em>small</em> boat drifted.</p><p>Farther out.</p>";
        await projects.WriteSceneContentAsync(chapter, scene, originalHtml);

        await InstallExtensionAsync(rpc);
        var started = await PanelAsync(rpc, "start");
        Assert.Null(started.Error);
        var status = started.Status;
        var connection = Assert.IsType<ManuscriptMcpConnection>(started.Connection);
        Assert.False(status.WriteEnabled);
        Assert.NotNull((await PanelAsync(rpc, "sceneEdits", "http://127.0.0.1/changed", true)).Error);

        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        var ct = deadline.Token;
        await using var client = await ConnectAsync(connection, protocolVersion, ct);
        var args = new Dictionary<string, object?> { ["chapterId"] = chapter.Guid, ["sceneId"] = scene.Id };
        var read = await client.CallToolAsync("read_scene", args, cancellationToken: ct);
        args["sceneRevision"] = Assert.IsType<JsonElement>(read.StructuredContent).GetProperty("sceneRevision").GetString();
        args["originalText"] = "small";
        args["replacementText"] = "<bright>";

        ValueTask<CallToolResult> ReplaceAsync() => client.CallToolAsync("replace_scene_text", args, cancellationToken: ct);
        async Task<bool> HasEditToolAsync()
            => (await client.ListToolsAsync(cancellationToken: ct)).Any(tool => tool.Name == "replace_scene_text");
        async Task<ManuscriptMcpStatus> SetWriteAsync(bool enabled)
            => (await PanelAsync(rpc, "sceneEdits", status.Url, enabled)).Status;

        Assert.False(await HasEditToolAsync());
        Assert.True((await ReplaceAsync()).IsError);
        Assert.True((await SetWriteAsync(true)).WriteEnabled);
        Assert.True(await HasEditToolAsync());

        host.Workspace.Editing.Set(chapter.Guid, scene.Id, true);
        Assert.True((await ReplaceAsync()).IsError);
        host.Workspace.Editing.Set(chapter.Guid, scene.Id, false);

        var edited = await ReplaceAsync();
        Assert.False(edited.IsError ?? false, (edited.Content.FirstOrDefault() as TextContentBlock)?.Text);
        Assert.Equal("<p>Her <em>&lt;bright&gt;</em> boat drifted.</p><p>Farther out.</p>",
            await projects.ReadSceneContentAsync(chapter, scene));
        var snapshots = new SnapshotService(projects, host.Workspace.FileService);
        Assert.Equal(originalHtml, Assert.Single(await snapshots.ListAsync(scene)).Content);
        Assert.True((await ReplaceAsync()).IsError);

        args["sceneRevision"] = Assert.IsType<JsonElement>(edited.StructuredContent).GetProperty("sceneRevision").GetString();
        args["originalText"] = "<bright>";
        args["replacementText"] = "quiet";
        Assert.False((await SetWriteAsync(false)).WriteEnabled);
        Assert.False(await HasEditToolAsync());
        Assert.True((await ReplaceAsync()).IsError);
        Assert.False((await client.CallToolAsync("read_scene", args, cancellationToken: ct)).IsError ?? false);
        Assert.Equal(connection, (await PanelAsync(rpc, "status")).Connection);

        await rpc.InvokeAsync<object>("extensions/setEnabled", McpExtension.ExtensionId, false);
        using var stopped = new HttpClient { Timeout = TestWait.Deadline, BaseAddress = new Uri(connection.Url) };
        await Assert.ThrowsAsync<HttpRequestException>(() => ProbeAsync(stopped, connection.Token));
        await rpc.InvokeAsync<object>("extensions/setEnabled", McpExtension.ExtensionId, true);
        var restarted = await PanelAsync(rpc, "start");
        Assert.Null(restarted.Error);
        Assert.False(restarted.Status.WriteEnabled);
        Assert.NotEqual(connection.Token, restarted.Connection?.Token);
    }

    private BackendHost CreateHost() => new(new Workspace(Path.Combine(_temp.Path, "settings"))
    {
        ExtensionsLoaderOverride = new ExtensionLoader(Path.Combine(_temp.Path, "extensions"))
    });

    private static async Task InstallExtensionAsync(JsonRpc rpc)
    {
        var installed = await rpc.InvokeAsync<JsonElement>("extensions/install",
            Path.Combine(AppContext.BaseDirectory, "Fixtures", "McpExtension"));
        var extension = Assert.Single(installed.EnumerateArray(),
            entry => entry.GetProperty("id").GetString() == McpExtension.ExtensionId);
        Assert.True(extension.GetProperty("isEnabled").GetBoolean(), extension.ToString());
        Assert.True(!extension.TryGetProperty("loadError", out var error) ||
                    error.ValueKind == JsonValueKind.Null, extension.ToString());
    }

    private static async Task<PanelState> PanelAsync(JsonRpc rpc, string action, string? url = null,
        bool enabled = false)
    {
        var response = await rpc.InvokeAsync<string>("extensions/webviewMessage",
            McpExtension.ExtensionId, McpExtension.ViewKey,
            JsonSerializer.Serialize(new { id = 1, action, url, enabled }));
        return JsonSerializer.Deserialize<PanelState>(response, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
    }

    private sealed record PanelState(ManuscriptMcpStatus Status, ManuscriptMcpConnection? Connection, string? Error);

    private static async Task<HttpStatusCode> ProbeAsync(HttpClient http, string? token = null,
        string? origin = null, string? host = null)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, http.BaseAddress)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json")
        };
        if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (origin != null) request.Headers.Add("Origin", origin);
        request.Headers.Host = host;
        using var response = await http.SendAsync(request);
        return response.StatusCode;
    }

    private static Task<McpClient> ConnectAsync(ManuscriptMcpConnection connection, string protocolVersion, CancellationToken ct)
        => McpClient.CreateAsync(new HttpClientTransport(new HttpClientTransportOptions
        {
            Endpoint = new Uri(connection.Url),
            TransportMode = HttpTransportMode.StreamableHttp,
            AdditionalHeaders = new Dictionary<string, string> { ["Authorization"] = "Bearer " + connection.Token }
        }), new McpClientOptions { ProtocolVersion = protocolVersion }, cancellationToken: ct);
}
