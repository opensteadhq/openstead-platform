import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const opensteadUrl = projectKeys.apiUrl ?? 'your-project-url'
  const opensteadKey = projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'

  const files = [
    {
      name: 'Program.cs',
      language: 'csharp',
      code: `
using Openstead;
using Supabase;

var url = "${opensteadUrl}";
var key = "${opensteadKey}";

var openstead = OpensteadClient.Create(url, key, new SupabaseOptions
{
    AutoConnectRealtime = true
});
await openstead.InitializeAsync();

var response = await openstead.From<Todo>().Get();
foreach (var todo in response.Models)
{
    Console.WriteLine(todo.Name);
}
`,
    },
    {
      name: 'Todo.cs',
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
