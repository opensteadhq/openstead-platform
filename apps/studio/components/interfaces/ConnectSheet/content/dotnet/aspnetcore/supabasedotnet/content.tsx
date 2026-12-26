import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const opensteadUrl = projectKeys.apiUrl ?? 'your-project-url'
  const opensteadKey = projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'

  const files = [
    {
      name: 'appsettings.json',
      language: 'json',
      code: `
{
  "Openstead": {
    "Url": "${opensteadUrl}",
    "Key": "${opensteadKey}"
  }
}
`,
    },
    {
      name: 'Program.cs',
      language: 'csharp',
      code: `
using Openstead;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddScoped(_ => OpensteadClient.Create(
    builder.Configuration["Openstead:Url"]!,
    builder.Configuration["Openstead:Key"]!
));

var app = builder.Build();

app.MapGet("/todos", async (Supabase.Client openstead) =>
{
    await openstead.InitializeAsync();
    var response = await openstead.From<Todo>().Get();
    return response.Models;
});

app.Run();
`,
    },
    {
      name: 'Models/Todo.cs',
      language: 'csharp',
      code: `
using Supabase.Postgrest.Attributes;
using Supabase.Postgrest.Models;

[Table("todos")]
public class Todo : BaseModel
{
    [PrimaryKey("id")]
    public long Id { get; set; }

    [Column("name")]
    public string Name { get; set; } = string.Empty;
}
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

// Used as a dynamic import
export default ContentFile
