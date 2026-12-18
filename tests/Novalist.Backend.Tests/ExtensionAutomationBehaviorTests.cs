using Novalist.Backend.Extensions;
using Novalist.Backend.Tests.TestHelpers;
using Novalist.Core.Models;
using Novalist.Core.Services;
using Novalist.Sdk.Automation;
using Xunit;

namespace Novalist.Backend.Tests;

[Collection("BackendStatics")]
public sealed class ExtensionAutomationBehaviorTests : IDisposable
{
    private readonly TempDir _temp = new();
    private CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task AvailabilityChangesAndDraftSwitchRevokeOnlyTheOldSession()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        using var gate = new SemaphoreSlim(1);
        using var service = new ExtensionAutomationService(workspace, gate);
        Assert.False(service.CanOpenSession);
        Assert.Throws<AutomationException>(() => service.OpenSession());
        var notifications = 0;
        service.AvailabilityChanged += () => throw new InvalidOperationException("A listener failed.");
        service.AvailabilityChanged += () => notifications++;
        await workspace.Projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        service.RevokeChangedScopes();
        service.RevokeChangedScopes();
        Assert.Equal(1, notifications);
        using var session = service.OpenSession();
        var book = await session.GetBookAsync(Ct);
        Assert.Equal("Book", book.Book);
        Assert.Equal(session.DraftName, book.Draft);
        using var callback = session.Stopped.Register(() => throw new InvalidOperationException("A stop callback failed."));
        var draft = await workspace.Projects.CreateDraftAsync("Other draft");
        await workspace.Projects.SwitchDraftAsync(draft.Id);
        service.RevokeChangedScopes();

        Assert.True(session.Stopped.IsCancellationRequested);
        Assert.Equal(1, notifications);
        session.Dispose();
        session.Stop();
        using var current = service.OpenSession();
        Assert.Equal("Other draft", (await current.GetBookAsync(Ct)).Draft);
        workspace.Projects.CloseProject();
        service.RevokeChangedScopes();
        Assert.True(current.Stopped.IsCancellationRequested);
        Assert.Equal(2, notifications);
        service.Dispose();
        Assert.Throws<ObjectDisposedException>(() => service.OpenSession());
    }

    [Fact]
    public async Task PagesExcludeHiddenScenesAndKeepSurrogatePairsIntact()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var first = await projects.CreateChapterAsync("First");
        var second = await projects.CreateChapterAsync("Second");
        var scene = await projects.CreateSceneAsync(first.Guid, "Public");
        var hidden = await projects.CreateSceneAsync(first.Guid, "Hidden");
        hidden.ExcludeFromExport = true;
        await projects.WriteSceneContentAsync(first, scene, "<p>A😀B</p>");
        using var gate = new SemaphoreSlim(1);
        using var session = new AutomationSession(workspace, gate);

        var chapters = await session.ListChaptersAsync(0, 1, Ct);
        Assert.Equal(first.Guid, Assert.Single(chapters.Items).Id);
        Assert.Equal(1, chapters.NextOffset);
        Assert.Equal(second.Guid, Assert.Single((await session.ListChaptersAsync(1, 1, Ct)).Items).Id);
        var scenes = await session.ListScenesAsync(first.Guid, 0, 1, Ct);
        Assert.Equal(scene.Id, Assert.Single(scenes.Items).Id);
        Assert.Null(scenes.NextOffset);
        await Assert.ThrowsAsync<AutomationException>(() => session.ReadSceneAsync(first.Guid, hidden.Id, 0, 10, Ct));
        var firstPage = await session.ReadSceneAsync(first.Guid, scene.Id, 0, 2, Ct);
        Assert.Equal("A", firstPage.Text);
        var secondPage = await session.ReadSceneAsync(first.Guid, scene.Id, firstPage.NextOffset!.Value, 1, Ct);
        Assert.Equal("😀", secondPage.Text);
        Assert.Equal(3, secondPage.NextOffset);
        Assert.Equal(firstPage.ContentHash, secondPage.ContentHash);
    }

    [Fact]
    public async Task SceneEditsRequirePermissionACurrentRevisionAndASavedEditor()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await projects.CreateChapterAsync("Chapter");
        var scene = await projects.CreateSceneAsync(chapter.Guid, "Scene");
        await projects.WriteSceneContentAsync(chapter, scene, "<p>Original</p>");
        using var gate = new SemaphoreSlim(1);
        using var session = new AutomationSession(workspace, gate);
        var saved = await session.ReadSceneAsync(chapter.Guid, scene.Id, 0, 100, Ct);

        Task<SceneEditResult> Edit(string revision) =>
            session.ReplaceSceneTextAsync(chapter.Guid, scene.Id, revision, "Original", "Revised", Ct);

        Assert.Contains("write access", (await Assert.ThrowsAsync<AutomationException>(() => Edit(saved.SceneRevision!))).Message);
        session.WriteEnabled = true;
        workspace.Editing.Set(chapter.Guid, scene.Id, true);
        Assert.Contains("unsaved", (await Assert.ThrowsAsync<AutomationException>(() => Edit(saved.SceneRevision!))).Message);
        workspace.Editing.Set(chapter.Guid, scene.Id, false);
        Assert.Contains("scene changed", (await Assert.ThrowsAsync<AutomationException>(() => Edit("stale"))).Message);
        var result = await Edit(saved.SceneRevision!);
        Assert.NotEqual(saved.SceneRevision, result.SceneRevision);
        Assert.Equal("<p>Revised</p>", await projects.ReadSceneContentAsync(chapter, scene));
    }

    [Fact]
    public async Task PlanningReadsRequireAccessAndReturnSavedBookMetadata()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var book = projects.ActiveBook!;
        book.Premise.Logline = "Reach the harbor.";
        book.Premise.Acts["Departure"] = "The ship leaves the harbor.";
        var plotlines = new PlotlineService(projects);
        var voyage = await plotlines.CreateAsync("Voyage");
        voyage.Steps.Add(new Novalist.Core.Models.PlotlineStep { Text = "Board the ship" });
        await plotlines.UpdateAsync(voyage);
        using var gate = new SemaphoreSlim(1);
        using var session = new AutomationSession(workspace, gate);

        await Assert.ThrowsAsync<AutomationException>(() => session.GetPremiseAsync(Ct));
        session.PlanningAccess = "read";
        var timeline = await session.ListTimelinesAsync(Ct);
        Assert.NotEmpty(timeline.Timelines);
        var premise = await session.GetPremiseAsync(Ct);
        Assert.Equal("Reach the harbor.", premise.Logline);
        Assert.Equal("The ship leaves the harbor.", Assert.Single(premise.Acts).Summary);
        var plotline = Assert.Single((await session.ListPlotlinesAsync(0, 10, Ct)).Items);
        Assert.Equal("Voyage", plotline.Name);
        Assert.Equal("Board the ship", Assert.Single(plotline.Steps).Text);
        await Assert.ThrowsAsync<AutomationException>(() => session.CreateTimelineAsync("Other", timeline.Revision, Ct));
    }

    [Fact]
    public async Task TimelineWritesValidateRevisionsAndRoundTripAnOutline()
    {
        using var workspace = new Workspace(Path.Combine(_temp.Path, "settings"));
        var projects = workspace.Projects;
        await projects.CreateProjectAsync(_temp.Path, "Novel", "Book");
        var chapter = await projects.CreateChapterAsync("Voyage");
        using var gate = new SemaphoreSlim(1);
        using var session = new AutomationSession(workspace, gate) { PlanningAccess = "write" };
        var catalog = await session.ListTimelinesAsync(Ct);
        var original = Assert.Single(catalog.Timelines);
        var templates = await session.ListTimelineTemplatesAsync(0, 100, Ct);
        var template = templates.Items.First();
        await Assert.ThrowsAsync<AutomationException>(() => session.ApplyTimelineTemplateAsync("missing", catalog.Revision, Ct));
        var applied = await session.ApplyTimelineTemplateAsync(template.Id, catalog.Revision, Ct);
        Assert.Equal(template.Id, applied.Result);

        var created = await session.CreateTimelineAsync("World", applied.Revision, Ct);
        await Assert.ThrowsAsync<AutomationException>(() => session.RenameTimelineAsync(created.Result.Id, "New", applied.Revision, Ct));
        var renamed = await session.RenameTimelineAsync(created.Result.Id, "History", created.Revision, Ct);
        await Assert.ThrowsAsync<AutomationException>(() => session.CreateTimelineAsync("", renamed.Revision, Ct));
        await Assert.ThrowsAsync<AutomationException>(() => session.CreateTimelineAsync("history", renamed.Revision, Ct));

        var revision = renamed.Revision;
        Task<TimelineEdit<TimelineEvent>> Save(TimelineEventPatch patch, string? id = null) =>
            session.SaveTimelineEventAsync(id, patch, revision, Ct);
        await Assert.ThrowsAsync<AutomationException>(() => Save(null!));
        await Assert.ThrowsAsync<AutomationException>(() => Save(new()));
        await Assert.ThrowsAsync<AutomationException>(() => Save(new("Event", CategoryId: "missing")));
        await Assert.ThrowsAsync<AutomationException>(() => Save(new("Event", LinkedChapterId: "missing")));
        await Assert.ThrowsAsync<AutomationException>(() => Save(new("Event", DependsOnFrom: "middle")));
        var anchor = await Save(new("Departure", "2030-01-01", TimelineIds: [created.Result.Id], LinkedChapterId: chapter.Guid));
        revision = anchor.Revision;
        var dependent = await Save(new("Arrival", DependsOnEventId: anchor.Result.Id,
            DependsOnFrom: "start", DependsOnOffsetDays: 2, TimelineIds: [created.Result.Id]));
        revision = dependent.Revision;
        await Assert.ThrowsAsync<AutomationException>(() => Save(new(DependsOnEventId: dependent.Result.Id), anchor.Result.Id));
        var events = await session.ListTimelineEventsAsync(created.Result.Id, 0, 10, Ct);
        Assert.Collection(events.Items, departure => Assert.Equal("Departure", departure.Title), arrival => Assert.Equal("Arrival", arrival.Title));
        var csv = await session.ExportTimelineOutlineAsync(0, 4000, Ct);
        Assert.Contains("Departure", csv.Text);
        await Assert.ThrowsAsync<AutomationException>(() => session.ImportTimelineOutlineAsync(null!, revision, Ct));
        await Assert.ThrowsAsync<AutomationException>(() => session.ImportTimelineOutlineAsync("invalid header", revision, Ct));
        const string invalidList = "Name,Date,Ends,Pin this date,Timeline name,Who Was There,Where,Category,Link to Chapter,Description\nInvalid,,,,,[bad,,,,";
        var error = await Assert.ThrowsAsync<AutomationException>(() => session.ImportTimelineOutlineAsync(invalidList, revision, Ct));
        Assert.Contains("invalid JSON", error.Message);
        const string nullItemList = "Name,Date,Ends,Pin this date,Timeline name,Who Was There,Where,Category,Link to Chapter,Description\nInvalid,,,,\"[null, \"\"  \"\"]\",,,,,";
        var nullError = await Assert.ThrowsAsync<AutomationException>(() => session.ImportTimelineOutlineAsync(nullItemList, revision, Ct));
        Assert.Contains("empty values", nullError.Message);

        Assert.False(AutomationSession.IsUnlinkedPath(
            Path.Combine(_temp.Path, "scene.novalist"), _temp.Path, _ => throw new IOException("probe failed")));
        Assert.False(AutomationSession.IsUnlinkedPath(
            Path.Combine(_temp.Path, "scene.novalist"), _temp.Path, _ => throw new UnauthorizedAccessException("denied")));

        var deleted = await session.DeleteTimelineEventAsync(dependent.Result.Id, revision, Ct);
        Assert.Equal(dependent.Result.Id, deleted.Result);
        var removed = await session.RemoveTimelineAsync(created.Result.Id, "delete", null, deleted.Revision, Ct);
        await Assert.ThrowsAsync<AutomationException>(() => session.RemoveTimelineAsync(original.Id, "delete", null, removed.Revision, Ct));
        Assert.True((await session.ImportTimelineOutlineAsync(csv.Text, removed.Revision, Ct)).Result > 0);
        const string validJsonList = "Name,Date,Ends,Pin this date,Timeline name,Who Was There,Where,Category,Link to Chapter,Description\nTrimmed,,,,\"[\"\" Main \"\"]\",\"[\"\" Aria \"\"]\",\"[\"\" Harbor \"\"]\",,,";
        var afterJson = await session.ImportTimelineOutlineAsync(validJsonList, (await session.ListTimelinesAsync(Ct)).Revision, Ct);
        Assert.Equal(1, afterJson.Result);
        Assert.Contains("Trimmed", (await session.ExportTimelineOutlineAsync(0, 4000, Ct)).Text);

        workspace.Projects.CloseProject();
        Assert.Equal("Book", session.BookName);
        Assert.Equal("Draft 1", session.DraftName);
    }

    public void Dispose() => _temp.Dispose();
}
