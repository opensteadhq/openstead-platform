import { MultipleCodeBlock } from 'ui-patterns/MultipleCodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'

const ContentFile = ({ projectKeys }: StepContentProps) => {
  const files = [
    {
      name: '.env',
      language: 'bash',
      code: `
OPENSTEAD_URL=${projectKeys.apiUrl ?? 'your-project-url'}
OPENSTEAD_PUBLISHABLE_KEY=${projectKeys.publishableKey ?? projectKeys.anonKey ?? 'your-publishable-key'}
        `,
    },
    {
      name: 'app.py',
      language: 'python',
      code: `
import os
from flask import Flask, render_template_string
from openstead import create_client, Client
from dotenv import load_dotenv

load_dotenv()

app = Flask(__name__)

openstead: Client = create_client(
    os.environ["OPENSTEAD_URL"],
    os.environ["OPENSTEAD_PUBLISHABLE_KEY"]
)

@app.route('/')
def index():
    response = openstead.table('todos').select("*").execute()
    todos = response.data

    return render_template_string(
        "<h1>Todos</h1><ul>{% for todo in todos %}<li>{{ todo.name }}</li>{% endfor %}</ul>",
        todos=todos,
    )

if __name__ == '__main__':
    app.run()
`,
    },
  ]

  return <MultipleCodeBlock files={files} />
}

export default ContentFile
