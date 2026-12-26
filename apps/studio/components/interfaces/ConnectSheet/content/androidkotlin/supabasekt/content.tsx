import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: 'app/build.gradle.kts',
      language: 'kotlin',
      code: `// Apply the Kotlin serialization plugin at the same version as your Kotlin plugin.
dependencies {
    implementation("io.github.jan-tennert.supabase:postgrest-kt:3.2.6")
    implementation("io.ktor:ktor-client-android:3.2.3")
}`,
    },
    {
      name: 'MainActivity.kt',
      language: 'kotlin',
      code: `
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.jan.supabase.createSupabaseClient
import io.github.jan.supabase.postgrest.Postgrest
import io.github.jan.supabase.postgrest.from

val openstead = createSupabaseClient(
    supabaseUrl = "${projectKeys.apiUrl ?? 'your-project-url'}",
    supabaseKey = "${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}"
  ) {
    install(Postgrest)
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                // A surface container using the 'background' color from the theme
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background
                ) {
                    TodoList()
                }
            }
        }
    }
}

@Composable
fun TodoList() {
    var todos by remember { mutableStateOf(emptyList<TodoItem>()) }
    LaunchedEffect(Unit) {
        todos = openstead.from("todos").select().decodeList<TodoItem>()
    }
    LazyColumn {
        items(
            todos,
            key = { item -> item.id },
        ) { item ->
            Text(
                item.name,
                modifier = Modifier.padding(8.dp),
            )
        }
    }
}
`,
    },
    {
      name: 'TodoItem.kt',
      language: 'kotlin',
      code: `
import kotlinx.serialization.Serializable

@Serializable
data class TodoItem(val id: Int, val name: String)
        `,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
