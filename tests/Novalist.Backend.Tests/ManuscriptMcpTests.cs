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

    [Fact]
    public async Task PlanningAccessControlsDiscoveryAndTimelineWritesOverMcp()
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
        var book = projects.ActiveBook!;
        book.Premise.Logline = "A voyage ends at the reef.";
        await new PlotlineService(projects).CreateAsync("Vaima");
        await InstallExtensionAsync(rpc);
        var started = await PanelAsync(rpc, "start");
        Assert.Null(started.Error);
        var status = started.Status;
        var connection = Assert.IsType<ManuscriptMcpConnection>(started.Connection);

        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        var ct = deadline.Token;
        await using var client = await ConnectAsync(connection, "2025-11-25", ct);
        ValueTask<CallToolResult> CallAsync(string tool, Dictionary<string, object?>? args = null)
            => client.CallToolAsync("planning_" + tool, args, cancellationToken: ct);
        async Task<JsonElement> ResultAsync(string tool, Dictionary<string, object?>? args = null)
        {
            var result = await CallAsync(tool, args);
            Assert.False(result.IsError ?? false, (result.Content.FirstOrDefault() as TextContentBlock)?.Text);
            return Assert.IsType<JsonElement>(result.StructuredContent);
        }
        async Task<ManuscriptMcpStatus> SetAccessAsync(string access)
            => (await PanelAsync(rpc, "planningAccess", status.Url, access: access)).Status;
        async Task<McpClientTool[]> PlanningToolsAsync() =>
            (await client.ListToolsAsync(cancellationToken: ct))
                .Where(tool => tool.Name.StartsWith("planning_", StringComparison.Ordinal)).ToArray();

        Assert.Equal("none", status.PlanningAccess);
        Assert.Empty(await PlanningToolsAsync());
        Assert.True((await CallAsync("list_timelines")).IsError);
        Assert.NotNull((await PanelAsync(rpc, "planningAccess", "http://127.0.0.1/stale", access: "write")).Error);
        await SetAccessAsync("read");
        Assert.Equal(6, (await PlanningToolsAsync()).Length);
        Assert.All(await PlanningToolsAsync(), t => Assert.True(t.ProtocolTool.Annotations?.ReadOnlyHint));
        var catalog = await ResultAsync("list_timelines");
        var revision = catalog.GetProperty("revision").GetString();
        var create = new Dictionary<string, object?> { ["name"] = "OC", ["revision"] = revision };
        Assert.True((await CallAsync("create_timeline", create)).IsError);
        Assert.Equal("A voyage ends at the reef.", (await ResultAsync("get_book_premise")).GetProperty("logline").GetString());
        var plotlines = await ResultAsync("list_plotlines");
        Assert.Equal("Vaima", Assert.Single(plotlines.GetProperty("items").EnumerateArray()).GetProperty("name").GetString());

        Assert.False((await SetAccessAsync("write")).WriteEnabled);
        Assert.Equal(13, (await PlanningToolsAsync()).Length);
        var track = await ResultAsync("create_timeline", create);
        Assert.True((await CallAsync("create_timeline", create)).IsError);
        var id = track.GetProperty("result").GetProperty("id").GetString();
        revision = track.GetProperty("revision").GetString();
        await rpc.InvokeAsync<object>("timeline/setActiveTimeline", id);

        var defaultEvent = await ResultAsync("save_timeline_event", new()
        {
            ["revision"] = revision, ["fields"] = new { title = "Unassigned event" },
        });
        var defaultId = defaultEvent.GetProperty("result").GetProperty("id").GetString();
        Assert.Null(Assert.Single(projects.ProjectSettings.Timeline.ManualEvents).TimelineIds);
        var removedDefault = await ResultAsync("delete_timeline_event", new()
        {
            ["revision"] = defaultEvent.GetProperty("revision").GetString(), ["eventId"] = defaultId,
        });
        revision = removedDefault.GetProperty("revision").GetString();

        var edited = await ResultAsync("save_timeline_event", new()
        {
            ["revision"] = revision,
            ["fields"] = new { title = "Vaima begins", date = "2030-01-01", timelineIds = new[] { id } },
        });
        var eventId = edited.GetProperty("result").GetProperty("id").GetString();
        revision = edited.GetProperty("revision").GetString();

        const string header = "Name,Date,Ends,Pin this date,Timeline name,Who Was There,Where,Category,Link to Chapter,Description";
        var import = new Dictionary<string, object?>
        {
            ["revision"] = revision,
            ["csv"] = header + "\nPirate raids,2044-01-01,,False,OC,,,,,Raids\ninvalid",
        };
        Assert.True((await CallAsync("import_timeline_outline", import)).IsError);
        Assert.Single(projects.ProjectSettings.Timeline.ManualEvents);
        import["csv"] = header + "\nPirate raids,2044-01-01,,False,OC,,,,,Raids";
        var imported = await ResultAsync("import_timeline_outline", import);
        Assert.Equal(1, imported.GetProperty("result").GetInt32());
        Assert.True((await CallAsync("import_timeline_outline", import)).IsError);
        revision = imported.GetProperty("revision").GetString();

        var page = await ResultAsync("list_timeline_events", new() { ["timelineId"] = id, ["limit"] = 1 });
        Assert.Equal(1, page.GetProperty("nextOffset").GetInt32());
        Assert.Equal(eventId, Assert.Single(page.GetProperty("items").EnumerateArray()).GetProperty("id").GetString());
        Assert.Contains("Pirate raids", (await ResultAsync("export_timeline_outline")).GetProperty("text").GetString());

        var renamed = await ResultAsync("rename_timeline", new()
        {
            ["timelineId"] = id, ["name"] = "Original", ["revision"] = revision,
        });
        revision = renamed.GetProperty("revision").GetString();
        var revisedEvent = await ResultAsync("save_timeline_event", new()
        {
            ["eventId"] = eventId, ["revision"] = revision, ["fields"] = new { description = "Refuge" },
        });
        var manuscriptEvent = revisedEvent.GetProperty("result");
        Assert.Equal("2030-01-01", manuscriptEvent.GetProperty("date").GetString());
        Assert.Equal(id, manuscriptEvent.GetProperty("timelineIds")[0].GetString());
        revision = revisedEvent.GetProperty("revision").GetString();
        var deleted = await ResultAsync("delete_timeline_event", new() { ["eventId"] = eventId, ["revision"] = revision });
        var removed = await ResultAsync("remove_timeline", new()
        {
            ["timelineId"] = id, ["disposition"] = "move", ["targetTimelineId"] = "main",
            ["revision"] = deleted.GetProperty("revision").GetString(),
        });
        Assert.Equal("Pirate raids", Assert.Single(projects.ProjectSettings.Timeline.ManualEvents).Title);
        Assert.Equal("main", Assert.Single(projects.ProjectSettings.Timeline.ManualEvents[0].TimelineIds!));

        var templates = await ResultAsync("list_timeline_templates");
        var templateId = templates.GetProperty("items")[0].GetProperty("id").GetString();
        await ResultAsync("apply_timeline_template", new()
        {
            ["templateId"] = templateId, ["revision"] = removed.GetProperty("revision").GetString(),
        });
        Assert.Equal(templateId, projects.ProjectSettings.Timeline.StructureTemplateId);
        var storedPath = Path.Combine(projects.ProjectRoot!, ".novalist", "settings.json");
        using var saved = JsonDocument.Parse(await File.ReadAllTextAsync(storedPath, ct));
        var savedTimeline = saved.RootElement.GetProperty("timeline");
        Assert.Equal(templateId, savedTimeline.GetProperty("structureTemplateId").GetString());
        Assert.Contains(savedTimeline.GetProperty("manualEvents").EnumerateArray(),
            e => e.GetProperty("title").GetString() == "Pirate raids");

        await SetAccessAsync("none");
        Assert.Empty(await PlanningToolsAsync());
        Assert.True((await CallAsync("list_timelines")).IsError);
        await PanelAsync(rpc, "stop");
        var restarted = await PanelAsync(rpc, "start");
        Assert.Null(restarted.Error);
        Assert.Equal("none", restarted.Status.PlanningAccess);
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
        bool enabled = false, string? access = null)
    {
        var response = await rpc.InvokeAsync<string>("extensions/webviewMessage",
            McpExtension.ExtensionId, McpExtension.ViewKey,
            JsonSerializer.Serialize(new { id = 1, action, url, enabled, access }));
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
