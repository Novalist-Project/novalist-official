using Novalist.Backend.Extensions;
using Novalist.Backend.Tests.TestHelpers;
using Novalist.Core.Models;
using Novalist.Core.Services;
using Novalist.Sdk.Automation;
using Xunit;

namespace Novalist.Backend.Tests;

[Collection("BackendStatics")]
public sealed class ExtensionAutomationTests : IDisposable
{
    private readonly TempDir _temp = new();
    public void Dispose() => _temp.Dispose();

    [Fact]
    public async Task CodexReadsLocalBookAndWorldBibleRecordsAndSkipsLinkedStorage()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await projects.CreateChapterAsync("Chapter");
        var scene = await projects.CreateSceneAsync(chapter.Guid, "Scene");
        var entities = new EntityService(projects);
        await entities.SaveCharacterAsync(new() { Name = "Local character", Ai = AiInclusion.Always });
        await entities.SaveItemAsync(new() { Name = "World item", Ai = AiInclusion.Always, IsWorldBible = true });
        var privateOverride = new CharacterData { Name = "Private book override", Ai = AiInclusion.Never };
        var eligibleLink = new CharacterData { Name = "Linked character", Ai = AiInclusion.Always };
        await entities.SaveCharacterAsync(new()
        {
            Id = privateOverride.Id, Name = "World override", Ai = AiInclusion.Always, IsWorldBible = true
        });
        var characterDirectory = Path.Combine(projects.ActiveBookRoot!, projects.ActiveBook!.CharacterFolder);
        foreach (var character in new[] { privateOverride, eligibleLink })
        {
            await entities.SaveCharacterAsync(character);
            var fileName = character.Id + ".json";
            var characterFile = Path.Combine(characterDirectory, fileName);
            var externalFile = Path.Combine(_temp.Path, fileName);
            File.Move(characterFile, externalFile);
            File.CreateSymbolicLink(characterFile, externalFile);
        }

        await entities.SaveLocationAsync(new() { Name = "Linked location", Ai = AiInclusion.Always });
        var locationDirectory = Path.Combine(projects.ActiveBookRoot!, projects.ActiveBook.LocationFolder);
        var otherDirectory = Path.Combine(_temp.Path, "other-locations");
        Directory.Move(locationDirectory, otherDirectory);
        Directory.CreateSymbolicLink(locationDirectory, otherDirectory);

        using var gate = new SemaphoreSlim(1, 1);
        using var scope = new AutomationSession(workspace, gate);
        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        var codex = await scope.ReadCodexAsync(chapter.Guid, scene.Id, 0, 4000, deadline.Token);

        Assert.Contains("Local character", codex.Text);
        Assert.Contains("World item", codex.Text);
        Assert.DoesNotContain("World override", codex.Text);
        Assert.DoesNotContain("Linked character", codex.Text);
        Assert.DoesNotContain("Linked location", codex.Text);
    }

    [Fact]
    public async Task ADeletedSceneFileIsUnavailableEvenWithTheRevisionOfABlankScene()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await projects.CreateChapterAsync("Chapter");
        var scene = await projects.CreateSceneAsync(chapter.Guid, "Scene");
        using var gate = new SemaphoreSlim(1, 1);
        using var scope = new AutomationSession(workspace, gate) { WriteEnabled = true };
        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        var ct = deadline.Token;
        var blank = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        var file = projects.GetSceneFilePath(chapter, scene);
        File.Delete(file);

        await Assert.ThrowsAsync<AutomationException>(() => scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct));
        await Assert.ThrowsAsync<AutomationException>(() => scope.ReplaceSceneTextAsync(chapter.Guid, scene.Id, blank.SceneRevision!, "", "New prose", ct));

        // The commit must also fail if deletion occurs after the initial scene read.
        var reference = new SceneRef(projects.ActiveBook!.Id, projects.ActiveBook.ActiveDraftId!, chapter.Guid, scene.Id);
        var request = new WritingCommitRequest(Guid.NewGuid().ToString("N"), 0,
            [new(reference, 0, "", "<p>New prose</p>", blank.SceneRevision)], []);
        var snapshotRequested = false;
        var result = await new WritingMutationCoordinator(workspace).CommitWithSnapshotAsync(request, () =>
        {
            snapshotRequested = true;
            return Task.CompletedTask;
        }, ct);
        Assert.Equal("retryable", result.Status);
        Assert.False(snapshotRequested);
        Assert.False(File.Exists(file));
    }

    [Fact]
    public async Task StaleScopesAndInvalidInputsAreRejectedAndStoppingCancelsQueuedReads()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await workspace.Projects.CreateChapterAsync("Chapter");
        var scene = await workspace.Projects.CreateSceneAsync(chapter.Guid, "Scene");
        using var gate = new SemaphoreSlim(1, 1);
        using var scope = new AutomationSession(workspace, gate);
        using var deadline = new CancellationTokenSource(TestWait.Deadline);
        var ct = deadline.Token;

        await Assert.ThrowsAsync<AutomationException>(() => scope.ListScenesAsync("absent", 0, 50, ct));
        await Assert.ThrowsAsync<AutomationException>(() => scope.ListChaptersAsync(-1, 50, ct));
        await Assert.ThrowsAsync<AutomationException>(() => scope.ReadSceneAsync(chapter.Guid, scene.Id, 100, 5, ct));

        // An edited file identity must not be exposed under a stale scene ID or repaired by a read.
        var scenePath = workspace.Projects.GetSceneFilePath(chapter, scene);
        var mismatched = FileFrontMatter.Build("different-id") + "<p>Different scene.</p>";
        await File.WriteAllTextAsync(scenePath, mismatched, ct);
        await Assert.ThrowsAsync<AutomationException>(() => scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 5, ct));
        Assert.Equal(mismatched, await File.ReadAllTextAsync(scenePath, ct));

        var draft = await workspace.Projects.CreateDraftAsync("Other draft", workspace.Projects.ActiveBook!.ActiveDraftId);
        var otherDraftRoot = Path.Combine(workspace.Projects.ActiveBookRoot!, "Drafts", draft.FolderName);
        var outside = Path.Combine(otherDraftRoot, Path.GetRelativePath(workspace.Projects.ActiveDraftRoot!, scenePath));
        await File.WriteAllTextAsync(outside, FileFrontMatter.Build(scene.Id) + "<p>Other draft text.</p>", ct);
        File.Delete(scenePath);
        File.CreateSymbolicLink(scenePath, outside);
        try
        {
            var error = await Assert.ThrowsAsync<AutomationException>(() => scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 5, ct));
            Assert.Contains("outside the shared draft", error.Message);
        }
        finally { File.Delete(scenePath); }

        await gate.WaitAsync(ct);
        try
        {
            var queued = scope.GetBookAsync(ct);
            Assert.False(queued.IsCompleted);
            scope.Stop();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => queued.WaitAsync(ct));
        }
        finally { gate.Release(); }

        using var stale = new AutomationSession(workspace, gate);
        workspace.Projects.CloseProject();
        await Assert.ThrowsAsync<AutomationException>(() => stale.GetBookAsync(ct));
    }

    [Fact]
    public async Task EditRejectsAmbiguousPassagesAndLinkedStorageAndCanStartABlankScene()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var projects = workspace.Projects;
        var chapter = await projects.CreateChapterAsync("First chapter");
        var scene = await projects.CreateSceneAsync(chapter.Guid, "Scene");
        using var gate = new SemaphoreSlim(1, 1);
        using var scope = new AutomationSession(workspace, gate) { WriteEnabled = true };
        var ct = CancellationToken.None;

        var blank = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        var created = await scope.ReplaceSceneTextAsync(chapter.Guid, scene.Id, blank.SceneRevision!, "", "banana and banana", ct);
        Task<SceneEditResult> ReplaceAsync(string original, string replacement, string? hash = null)
            => scope.ReplaceSceneTextAsync(chapter.Guid, scene.Id, hash ?? created.SceneRevision, original, replacement, ct);

        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana", "pear"));
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana", "two\nlines"));
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana", "banana"));
        var sceneFile = projects.GetSceneFilePath(chapter, scene);
        var linkedFile = Path.Combine(projects.ActiveDraftRoot!, "linked-prose.txt");
        File.Move(sceneFile, linkedFile);
        File.CreateSymbolicLink(sceneFile, linkedFile);
        try
        {
            var error = await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana and", "mango and"));
            Assert.Contains("linked", error.Message);
        }
        finally
        {
            File.Delete(sceneFile);
            File.Move(linkedFile, sceneFile);
        }

        var snapshots = Path.Combine(projects.ActiveDraftRoot!, projects.ActiveBook!.SnapshotFolder, scene.Id);
        var externalSnapshots = Path.Combine(_temp.Path, "other-snapshots");
        Directory.Move(snapshots, externalSnapshots);
        Directory.CreateSymbolicLink(snapshots, externalSnapshots);
        try
        {
            var error = await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana and", "mango and"));
            Assert.Contains("draft storage is linked", error.Message);
        }
        finally
        {
            Directory.Delete(snapshots);
            Directory.Move(externalSnapshots, snapshots);
        }

        var history = Path.Combine(projects.ProjectRoot!, ".novalist", "word-history.jsonl");
        var externalHistory = Path.Combine(_temp.Path, "outside-history.jsonl");
        File.Move(history, externalHistory);
        File.CreateSymbolicLink(history, externalHistory);
        try
        {
            var error = await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana and", "mango and"));
            Assert.Contains("word history", error.Message);
        }
        finally
        {
            File.Delete(history);
            File.Move(externalHistory, history);
        }

        var journal = Path.Combine(projects.ProjectRoot!, ".novalist", "writing-operations");
        var externalJournal = Path.Combine(_temp.Path, "outside-journal");
        Directory.Move(journal, externalJournal);
        Directory.CreateSymbolicLink(journal, externalJournal);
        try
        {
            var error = await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana and", "mango and"));
            Assert.Contains("journal", error.Message);
        }
        finally
        {
            Directory.Delete(journal);
            Directory.Move(externalJournal, journal);
        }

        var manifest = Path.Combine(projects.ActiveDraftRoot!, "scenes.json");
        var healthyManifest = await File.ReadAllTextAsync(manifest, ct);
        await File.WriteAllTextAsync(manifest, "{", ct);
        try
        {
            await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("banana and", "mango and"));
            Assert.Equal("<p>banana and banana</p>", await projects.ReadSceneContentAsync(chapter, scene));
        }
        finally { await File.WriteAllTextAsync(manifest, healthyManifest, ct); }

        await projects.WriteSceneContentAsync(chapter, scene, "<p>Her <ins data-nl-change=\"suggestion\">new</ins> boat.</p>");
        var suggestions = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("boat", "ship", suggestions.SceneRevision));

        const string table = "<table><tr><td>sea</td><td>port</td></tr></table>";
        await projects.WriteSceneContentAsync(chapter, scene, table);
        var cells = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        Assert.Equal("sea\nport", cells.Text);
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("seaport", "harbour", cells.SceneRevision));
        Assert.Equal(table, await projects.ReadSceneContentAsync(chapter, scene));

        const string nested = "<ul><li>parent<ul><li>child</li></ul></li></ul>";
        await projects.WriteSceneContentAsync(chapter, scene, nested);
        var list = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        Assert.Equal("parent\nchild", list.Text);
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("parentchild", "new", list.SceneRevision));
        Assert.Equal(nested, await projects.ReadSceneContentAsync(chapter, scene));

        const string footnote = """<p>sea<sup class="nv-fn" data-fn-id="note">1</sup> port</p>""";
        await projects.WriteSceneContentAsync(chapter, scene, footnote);
        var annotated = await scope.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, ct);
        Assert.Equal("sea\n port", annotated.Text);
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("sea1 port", "shore", annotated.SceneRevision));
        await Assert.ThrowsAsync<AutomationException>(() => ReplaceAsync("sea port", "shore", annotated.SceneRevision));
        await ReplaceAsync("sea", "ocean", annotated.SceneRevision);
        Assert.Equal(footnote.Replace("sea", "ocean"), await projects.ReadSceneContentAsync(chapter, scene));
    }

    [Fact]
    public async Task PlanningEditsRejectLinkedSettingsStorage()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var settingsPath = Path.Combine(workspace.Projects.ProjectRoot!, ".novalist", "settings.json");
        var destination = Path.Combine(_temp.Path, "shared-settings.json");
        File.Move(settingsPath, destination);
        File.CreateSymbolicLink(settingsPath, destination);
        try
        {
            var original = await File.ReadAllTextAsync(destination);
            using var gate = new SemaphoreSlim(1, 1);
            using var scope = new AutomationSession(workspace, gate) { PlanningAccess = "write" };
            var ct = TestContext.Current.CancellationToken;
            var catalog = await scope.ListTimelinesAsync(ct);
            var error = await Assert.ThrowsAsync<AutomationException>(() =>
                scope.CreateTimelineAsync("OC", catalog.Revision, ct));
            Assert.Contains("linked", error.Message);
            Assert.Equal(original, await File.ReadAllTextAsync(destination, ct));
        }
        finally { File.Delete(settingsPath); }
    }
}
