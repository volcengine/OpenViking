import React from 'react';
import {
  Article, Lead, P, H2, A, Pre, InlineCode, Strong, Figure, Table, Callout, Ul, Li,
} from '../../blog-components';
import { SealFigureStyles } from './figures/styles.jsx';
import { SealPairMessage, SealPairToolCall, SealPairEnv } from './figures/seal-pair.jsx';
import { LeakCount } from './figures/leak-count.jsx';
import { SealJourney } from './figures/seal-journey.jsx';
import { RenameFlow } from './figures/rename-flow.jsx';
import studioToggleZh from './assets/studio-seal-toggle.zh.png';
import studioToggleEn from './assets/studio-seal-toggle.en.png';

const SLUG = 'openviking-gateway-seal-secrets';
const LLM_PATH = `/post/${SLUG}/llm.txt`;
const COVER = `/assets/covers/${SLUG}.webp`;
const CARD_COVER = `/assets/covers/${SLUG}-card.webp`;

const DRAGOS_URL = 'https://www.dragos.com/blog/ai-supply-chain-security-canary-tokens';
const BETTERLEAKS_URL = 'https://github.com/betterleaks/betterleaks';
const QUICKSTART_URL = {
  zh: 'https://docs.openviking.ai/zh/gateway/02-quickstart',
  en: 'https://docs.openviking.ai/en/gateway/02-quickstart',
};
const GATEWAY_API_URL = {
  zh: 'https://docs.openviking.ai/zh/api/25-gateway',
  en: 'https://docs.openviking.ai/en/api/25-gateway',
};
const SEAL_DOCS_URL = {
  zh: 'https://docs.openviking.ai/zh/gateway/14-seal-secrets',
  en: 'https://docs.openviking.ai/en/gateway/14-seal-secrets',
};

const REF_CRED = '{{ov_privacy:alice:viking://~/privacy/credential/github#/values/token}}';

const WHOAMI_RESPONSE = `
HTTP 200
{"login": "alice", "scopes": ["repo", "read:org"]}
`;

const UPSERT_ARGS = `
{
  "category": "credential",
  "target_key": "github",
  "values": {
    "token": "{{ov_privacy:alice:viking://~/privacy/auto/github-6t8f24#/values/token}}"
  },
  "description": "GitHub PAT used by acme-site deploy.sh (scopes: repo, read:org)"
}
`;

const UPSERT_CMD = {
  zh: `ov privacy upsert credential prod-db --field password='<你的数据库密码>'`,
  en: `ov privacy upsert credential prod-db --field password='<your database password>'`,
};

const CLAUDE_CODE_ENV = {
  zh: `
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<网关密钥>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
`,
  en: `
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
`,
};

const REQUEST_LOG_LINE = '{"secrets_sealed": 1, "secrets_enrolled": 1, "secrets_unsealed": 0, "seal_calls": 2, "seal_cache_hits": 22, "seal_ms": 25.59}';

const PRIVACY_RUN_CMD = `ov privacy run --env GITHUB_TOKEN='${REF_CRED}' -- gh api user`;

function SealSecretsPost({ t }) {
  return (
    <Article>
      <SealFigureStyles />

      <Lead>{t({
        zh: '调试到一半，把 token 直接贴进对话框，让 Agent“用这个再试一次”，这事我们自己也常干。贴的时候很少有人想到，这串字符会跟着这条消息发给模型服务商，之后每一轮请求还会把它再带一遍。',
        en: 'Halfway through debugging, you paste a token straight into the chat and tell the agent to “try again with this.” We do it often enough ourselves. Few people stop to think, as they paste, that the string goes to the model provider along with the message, and that every request after it carries it again.',
      })}</Lead>

      <P>{t({
        zh: 'OpenViking 网关是夹在 Agent 和模型服务商之间的一层代理：Agent 把请求发给它，它补上记忆，再转发给模型。v0.5.7 给它加了一个开关，叫“封存密钥”。',
        en: 'OpenViking Gateway is a proxy between your agent and the model provider. The agent sends its requests to the gateway, which adds memory and forwards them to the model. In v0.5.7 the gateway gained a switch called Seal secrets.',
      })}</P>

      <P>{t({
        zh: '打开以后，同一条消息在网关两侧是这样的。上面是我们在 pi（一个开源的命令行 coding agent，和 Claude Code 差不多）里敲的，下面是出了网关、发往模型的版本。',
        en: 'With the switch on, this is the same message on either side of the gateway. On top is what we typed into pi, an open-source command-line coding agent similar to Claude Code; below it is the version that leaves the gateway for the model.',
      })}</P>

      <SealPairMessage />

      <P>{t({
        zh: <>整句话里只有 token 变了。它是为这次测试随机生成的假 token，这里只显示前 8 位；<InlineCode>127.0.0.1:8787</InlineCode> 是我们在本机起的测试服务，只认这一个 token。模型还会另外收到一段说明，告诉它这串引用是什么、怎么用。</>,
        en: <>The token is the only thing that changed. It&apos;s a fake we generated at random for this test, and only its first 8 characters are shown here. <InlineCode>127.0.0.1:8787</InlineCode> is a test service we ran on our own machine, and it accepts this one token and nothing else. The model also receives a separate note telling it what the reference is and how to use it.</>,
      })}</P>

      <H2 id="where-it-goes">{t({ zh: '这串字符本来会去哪', en: 'Where that string would have gone' })}</H2>

      <P>{t({
        zh: <>Agent 的每个请求都带着完整的对话历史。token 贴进去一次，之后每一轮都会重发；Agent 读了 <InlineCode>.env</InlineCode>，或者跑了一条会回显密钥的命令，工具输出里的那一份也跟着发出去。</>,
        en: <>Every request an agent makes carries the full conversation history. Paste a token once and it is resent on every turn after that. If the agent reads <InlineCode>.env</InlineCode>, or runs a command that echoes the secret, the copy in the tool output goes out too.</>,
      })}</P>

      <P>{t({
        zh: '我们把这次测试的流量在网关两侧都录了下来。一共三轮对话、8 次模型请求，客户端发给网关的请求体里，这个 token 出现了 18 次。没有封存的话，这 18 次都会原样到达模型服务商。',
        en: 'We recorded the traffic from this test on both sides of the gateway. Across three turns and 8 model requests, the token appeared 18 times in the request bodies the client sent to the gateway. Without sealing, all 18 would have reached the model provider unchanged.',
      })}</P>

      <P>{t({
        zh: <>请求发出去以后会经过谁，用户基本看不到。Dragos 的 HD Moore 在 2026 年 11 月公布了一项实验：他们用五个月时间，往常用的 AI 服务发了约两百万条带诱饵凭据的 prompt，发现有三家托管服务商的数据正被攻击者窃取，有的诱饵 AWS key 在请求发出后几小时内就被人拿去试了。<A href={DRAGOS_URL}>文中</A>有一句话说得很直白：“every hop can see the entire prompt and response.”</>,
        en: <>Once a request leaves, users can see almost nothing of who it passes through. In November 2026, HD Moore of Dragos published an experiment. Over five months, the team sent about two million prompts carrying decoy credentials to widely used AI services, and found attackers actively stealing data from three hosting providers. Some of the decoy AWS keys were tried within hours of the request going out. <A href={DRAGOS_URL}>The write-up</A> puts it bluntly: “every hop can see the entire prompt and response.”</>,
      })}</P>

      <H2 id="working-with-references">{t({ zh: '模型拿着引用怎么干活', en: 'How the model works with a reference' })}</H2>

      <P>{t({
        zh: <>最省事的办法是打码，把 token 换成一串星号再发出去。可 Agent 接下来要拿它拼 <InlineCode>curl</InlineCode>，模型手里只有星号，写出来的命令跑不通。所以替换要能换回去，而且得等到工具真正执行的那一刻再换。</>,
        en: <>The simplest approach is masking: replace the token with asterisks before it goes out. But the agent&apos;s next step is to build a <InlineCode>curl</InlineCode> command with it, and a model that only has the asterisks writes a command that won&apos;t run. So the replacement has to be reversible, and the reversal has to wait until the moment a tool actually runs.</>,
      })}</P>

      <P>{t({
        zh: '封存密钥做的就是这件事。请求发往模型之前，网关把其中的文本交给 OpenViking 服务端（下文叫 Server），由它把密钥换成引用：',
        en: 'That is what Seal secrets does. Before a request goes to the model, the gateway hands its text to OpenViking Server (the Server from here on), which replaces the secrets with references:',
      })}</P>

      <Pre lang="text" lineNumbers={false}>{REF_CRED}</Pre>

      <P>{t({
        zh: '引用写明了所有者、存放的条目和字段。它本身不是密钥，只有 alice 自己的 OpenViking 身份能把它换回真值。',
        en: "A reference names the owner, the entry the secret is stored in, and the field. It is not the secret itself, and only alice's own OpenViking identity can turn it back into the real value.",
      })}</P>

      <P>{t({
        zh: <>模型收到引用，照常写工具调用。下面是录到的同一条工具调用在网关两侧的样子，只保留了 <InlineCode>curl</InlineCode> 这一段，前面切换目录、后面打印响应体的命令都去掉了。</>,
        en: <>The model gets the reference and writes tool calls as usual. Below is one recorded tool call on both sides of the gateway, cut down to the <InlineCode>curl</InlineCode> part: we removed the directory change before it and the command that printed the response body after it.</>,
      })}</P>

      <SealPairToolCall />

      <P>{t({
        zh: <>网关在把这条回复交给 pi 之前，把工具参数里的引用换回了真值，pi 执行的是带着真 token 的 <InlineCode>curl</InlineCode>。测试服务只认真 token，它的回答是：</>,
        en: <>Before handing the reply to pi, the gateway turned the reference in the tool arguments back into the real value, so pi ran <InlineCode>curl</InlineCode> with the real token. The test service accepts only the real token, and it answered:</>,
      })}</P>

      <Pre lang="text" lineNumbers={false}>{WHOAMI_RESPONSE}</Pre>

      <P>{t({
        zh: '换回真值只发生在客户端工具调用的参数里。模型写给你看的正文里不会出现真值，网关自己的记录里留的也只是引用。',
        en: "References are turned back into real values only in the arguments of client tool calls. The real value never appears in the text the model writes for you, and the gateway's own records keep only the reference.",
      })}</P>

      <P>{t({
        zh: <>反过来也一样。后来我们让 Agent 把 token 写进 <InlineCode>.env</InlineCode>，跑通了部署脚本，再让它把这个文件读一遍。</>,
        en: <>It works in the other direction too. Later we had the agent write the token into <InlineCode>.env</InlineCode>, get the deploy script working, and then read the file back.</>,
      })}</P>

      <SealPairEnv />

      <P>{t({
        zh: '它在回复里是这么说的：“文件在磁盘上存的确实是真 token，只是 OpenViking 在我这侧把它封成了引用……你要看真值直接在自己终端 cat .env 就行。”',
        en: 'Its reply, translated from Chinese: “The file on disk really does hold the real token; OpenViking just sealed it into a reference on my side… If you want to see the real value, just run cat .env in your own terminal.”',
      })}</P>

      <P>{t({
        zh: '再看那组数字：同样的 8 次请求，客户端一侧 token 出现了 18 次，网关发给模型的请求体里是 0 次。我们后来换模型又录了三遍，模型走的步骤每次都不太一样。四次录制里，客户端一侧的次数在 18 到 28 之间，模型一侧每次都是 0。',
        en: 'Now back to the numbers. Over the same 8 requests, the token appeared 18 times on the client side and 0 times in the request bodies the gateway sent to the model. We later recorded the session three more times with other models, and the steps the model took differed a little each time. Across the four recordings, the client-side count ranged from 18 to 28. The model side was 0 every time.',
      })}</P>

      <LeakCount />

      <P>{t({
        zh: '把一个 token 从贴进去到用完的全过程画出来，是这样一圈：',
        en: 'Here is the whole trip a token makes, from being pasted in to being used:',
      })}</P>

      <SealJourney />

      <P>{t({
        zh: <>隐私计算里有个说法叫“可用不可见”：Agent 用得上这个密钥，模型看不见它。这个思路并不新，1Password 的 <InlineCode>op://</InlineCode> 引用加 <InlineCode>op run</InlineCode> 早就在命令行里这样做了，配置里写引用，执行时才解析成真值。封存密钥把同一件事放到了网关上，对经过它的每条消息和每次工具调用生效，客户端不用改。</>,
        en: <>Chinese writing on privacy-preserving computation has a phrase for this, 可用不可见, roughly “usable but not visible”: the agent can use the secret, and the model can&apos;t see it. The idea isn&apos;t new. 1Password&apos;s <InlineCode>op://</InlineCode> references and <InlineCode>op run</InlineCode> have long done this on the command line: the config holds a reference, which is resolved to the real value only when the command runs. Seal secrets brings the same idea to the gateway. It applies to every message and every tool call that passes through, and the client needs no changes.</>,
      })}</P>

      <H2 id="naming-a-secret">{t({ zh: '模型给密钥起了名字，却从没见过它', en: 'The model named a secret it never saw' })}</H2>

      <P>{t({
        zh: <>开头那段对照里，引用指向的是 <InlineCode>auto/github-6t8f24</InlineCode>。这个 token 之前没有登记过，OpenViking 的探测器认出它是 GitHub token，先用一个自动生成的名字把它存进 <InlineCode>auto</InlineCode> 分类，再在这条消息后面附一段说明，请模型把它存到一个正式的名字下。</>,
        en: <>In the comparison at the top, the reference pointed to <InlineCode>auto/github-6t8f24</InlineCode>. The token hadn&apos;t been stored before. OpenViking&apos;s detector recognized it as a GitHub token, stored it in the <InlineCode>auto</InlineCode> category under a generated name, and appended a note to the message asking the model to save it under a proper name.</>,
      })}</P>

      <P>{t({
        zh: '模型看不到值，怎么保存？办法是把引用本身当作值传进去。这是录到的调用参数：',
        en: "How does a model save a value it can't see? It passes the reference itself as the value. Here are the recorded call arguments:",
      })}</P>

      <Pre lang="json">{UPSERT_ARGS}</Pre>

      <P>{t({
        zh: <>Server 发现这个值是一个指向调用者自己条目的引用，就在服务端把真值挪到 <InlineCode>credential/github</InlineCode>，再删掉 <InlineCode>auto</InlineCode> 里的临时条目。从这一步起，对话里用的都是 <InlineCode>credential/github</InlineCode> 这个引用，前面读 <InlineCode>.env</InlineCode> 时看到的就是它。</>,
        en: <>The Server sees that the value is a reference to the caller&apos;s own entry, so it moves the real value to <InlineCode>credential/github</InlineCode> on the server side and deletes the temporary entry in <InlineCode>auto</InlineCode>. From that point on, the conversation uses the <InlineCode>credential/github</InlineCode> reference. It&apos;s the one the model saw when it read <InlineCode>.env</InlineCode> earlier.</>,
      })}</P>

      <RenameFlow />

      <P>{t({
        zh: '轮换也不用另做什么：以后换了新 token，历史消息里残留的旧值照样会被换成这个字段的引用。',
        en: 'Rotating the token takes no extra work either. If you switch to a new token later, the old value left in earlier messages is still replaced with this field\'s reference.',
      })}</P>

      <P>{t({
        zh: '到这里，模型用这个 token 调通了接口，给它起了名字，还照着项目里的部署脚本写了一句描述，却一次也没见过它。',
        en: "By this point the model had used the token in a working API call, given it a name, and written a description of it from the project's deploy script, without seeing it once.",
      })}</P>

      <P>{t({
        zh: <>能自动认出来的是有固定格式的凭据，比如 GitHub、OpenAI、Anthropic、Slack 的 token，以及 AWS 和火山引擎的 Access Key ID。内置规则一共 207 条，其中 191 条来自开源项目 <A href={BETTERLEAKS_URL}>Betterleaks</A>（MIT 许可）。数据库密码、AWS Secret Access Key 这类没有固定格式的值，探测器认不出来，要先手动存一次，之后才会被封存：</>,
        en: <>Automatic detection works for credentials with a fixed format, such as GitHub, OpenAI, Anthropic and Slack tokens, and AWS and Volcengine access key IDs. There are 207 built-in rules, 191 of them from the open-source project <A href={BETTERLEAKS_URL}>Betterleaks</A> (MIT licensed). The detector can&apos;t recognize values with no fixed format, such as database passwords or AWS secret access keys. Store one by hand once, and it is sealed from then on:</>,
      })}</P>

      <Pre lang="bash" lineNumbers={false}>{t(UPSERT_CMD)}</Pre>

      <H2 id="turn-it-on">{t({ zh: '打开它', en: 'Turning it on' })}</H2>

      <P>{t({
        zh: <>需要 OpenViking Server 0.5.7 或更高版本。还没用过网关的话，先按<A href={t(QUICKSTART_URL)}>网关快速上手</A>开启网关、签发一个网关密钥，再把 Agent 的模型地址指向网关。以 Claude Code 为例：</>,
        en: <>You need OpenViking Server 0.5.7 or later. If you haven&apos;t used the gateway yet, follow the <A href={t(QUICKSTART_URL)}>gateway quickstart</A> to enable it, issue a gateway key, and point your agent&apos;s model endpoint at the gateway. With Claude Code, for example:</>,
      })}</P>

      <Pre lang="bash" lineNumbers={false}>{t(CLAUDE_CODE_ENV)}</Pre>

      <P>{t({
        zh: '然后在 Studio（OpenViking 的网页控制台）里进入 OpenViking 网关，打开“上下文配置”。每个网关密钥都绑着一份上下文配置，网关按它决定对请求做哪些处理。选这个密钥用的那一份，把“封存密钥”打开。',
        en: 'Then, in Studio (OpenViking\'s web console), go to OpenViking Gateway and open the Profiles tab. Every gateway key is bound to a context profile, which tells the gateway how to handle that key\'s requests. Pick the profile your key uses and turn on Seal secrets.',
      })}</P>

      <Figure
        src={t({ zh: studioToggleZh, en: studioToggleEn })}
        alt={t({
          zh: 'Studio 上下文配置页里的两个开关：“封存密钥”已打开，“同时登记工具输出中的密钥”保持关闭',
          en: 'Two switches on a context profile page in Studio: “Seal secrets” is on, and “Also store secrets found in tool output” is off',
        })}
        caption={t({
          zh: 'Studio 里的两个开关，第二个默认关闭。',
          en: 'The two switches in Studio. The second one is off by default.',
        })}
        frame="frame"
      />

      <div className="ovs-table">
        <Table
          headers={[
            t({ zh: 'Studio 名称', en: 'Studio label' }),
            t({ zh: 'API 名称', en: 'API name' }),
            t({ zh: '默认', en: 'Default' }),
            t({ zh: '作用', en: 'What it does' }),
          ]}
          rows={[
            [
              t({ zh: '封存密钥', en: 'Seal secrets' }),
              <InlineCode>seal_secrets</InlineCode>,
              t({ zh: '关闭', en: 'Off' }),
              t({
                zh: '把已登记的密钥和用户新输入的 token 换成引用，客户端工具拿到真值',
                en: 'Replaces registered secrets, and new tokens the user types, with references; client tools get the real value',
              }),
            ],
            [
              t({ zh: '同时登记工具输出中的密钥', en: 'Also store secrets found in tool output' }),
              <InlineCode>enroll_tool_secrets</InlineCode>,
              t({ zh: '关闭', en: 'Off' }),
              t({
                zh: '工具结果和附带内容里的新 token 也登记。只在“封存密钥”打开时生效',
                en: 'Also stores new tokens found in tool results and attached content. Only works while Seal secrets is on',
              }),
            ],
          ]}
        />
      </div>

      <P>{t({
        zh: '开关一改就生效，进行中的对话也一样。客户端没法用请求头改它们。',
        en: 'A change takes effect right away, including in conversations already under way. Clients cannot change either switch with a request header.',
      })}</P>

      <P>{t({
        zh: <>想确认它在工作，看网关的请求日志。每个请求都会记下封存了多少段文本、新登记了几个值、换回了几个引用、花了多少时间。Studio 的“请求日志”页面目前还不显示这几项，要通过<A href={t(GATEWAY_API_URL)}>管理接口</A> <InlineCode>GET /gateway/admin/logs</InlineCode> 读取。这是上面第一个请求的记录，只摘了和封存有关的字段：</>,
        en: <>To check that it&apos;s working, look at the gateway&apos;s request log. For each request it records how many texts were sealed, how many values were newly stored, how many references were turned back into real values, and how long sealing took. Studio&apos;s Requests page doesn&apos;t show these fields yet; read them through the <A href={t(GATEWAY_API_URL)}>management API</A> at <InlineCode>GET /gateway/admin/logs</InlineCode>. Here is the entry for the first request above, trimmed to the sealing fields:</>,
      })}</P>

      <Pre lang="json" lineNumbers={false}>{REQUEST_LOG_LINE}</Pre>

      <P>{t({
        zh: '日志只记数量，不记值，也不记引用。这次录制里 8 个请求的封存耗时在 3.7 到 25.6 毫秒之间。网关和 Server 跑在同一台笔记本上，这个数字只能当个参考。',
        en: 'The log records only counts, never a value or a reference. In this recording, sealing took between 3.7 and 25.6 ms per request across the 8 requests. The gateway and the Server ran on the same laptop, so treat these numbers as a rough reference only.',
      })}</P>

      <H2 id="not-covered">{t({ zh: '它不管的事', en: 'What it does not cover' })}</H2>

      <P>{t({
        zh: '封存防的是正常使用中密钥被无意发出去。下面这些不在它的范围内。',
        en: 'Sealing guards against secrets being sent out by accident during normal use. These things are outside its scope:',
      })}</P>

      <Ul>
        <Li>{t({
          zh: <><Strong>恶意的模型和不可信的本机环境。</Strong>真值最后会交到本机的工具手里，本机不可信的话封存帮不上忙。</>,
          en: <><Strong>A malicious model, or an untrusted local machine.</Strong> In the end the real value is handed to the tools on your machine. If that machine can&apos;t be trusted, sealing can&apos;t help.</>,
        })}</Li>
        <Li>{t({
          zh: <><Strong>客户端自己的对话记录。</Strong>你粘贴的原文和换回真值后的工具参数都留在客户端本地。比如那条写 <InlineCode>.env</InlineCode> 的命令，在 pi 的界面里显示的就是真 token。</>,
          en: <><Strong>The client&apos;s own transcript.</Strong> The text you pasted and the tool arguments with real values swapped back in both stay in the client&apos;s local history. The command that wrote <InlineCode>.env</InlineCode>, for example, shows the real token in pi&apos;s interface.</>,
        })}</Li>
        <Li>{t({
          zh: <><Strong>认不出来的值。</Strong>包括短于 6 个字符的值、没有固定格式又没登记过的值，以及你加进 <InlineCode>never_mask</InlineCode> 的值。</>,
          en: <><Strong>Values it doesn&apos;t recognize.</Strong> These include values shorter than 6 characters, values with no fixed format that were never stored, and values you have added to <InlineCode>never_mask</InlineCode>.</>,
        })}</Li>
        <Li>{t({
          zh: <><Strong>非 JSON 的请求体。</Strong>比如文件上传，会原样转发。</>,
          en: <><Strong>Non-JSON request bodies.</Strong> File uploads, for example, are forwarded unchanged.</>,
        })}</Li>
        <Li>{t({
          zh: <><Strong>名字里不带 <InlineCode>openviking</InlineCode> 的 OpenViking 工具。</Strong>网关靠名称认出 OpenViking 自己的工具。如果注册 MCP 服务器时起了别的名字（比如 <InlineCode>ov</InlineCode>），<InlineCode>privacy_upsert</InlineCode>、<InlineCode>write</InlineCode> 这类调用会被当成普通工具，参数里的引用照样换回真值，不会像前面那样原样传给 Server。</>,
          en: <><Strong>OpenViking tools without <InlineCode>openviking</InlineCode> in their name.</Strong> The gateway recognizes OpenViking&apos;s own tools by name. If you registered the MCP server under a different name (<InlineCode>ov</InlineCode>, say), calls such as <InlineCode>privacy_upsert</InlineCode> and <InlineCode>write</InlineCode> are treated as ordinary tool calls. The references in their arguments are turned back into real values like any others, instead of reaching the Server unchanged as they did earlier.</>,
        })}</Li>
      </Ul>

      <Callout type="tip">
        <P>{t({
          zh: <>自动登记没有确认步骤。认错了就运行 <InlineCode>ov privacy delete auto &lt;名称&gt; --yes</InlineCode> 删掉这个条目，再把这个值加进 <InlineCode>never_mask</InlineCode>。</>,
          en: <>New tokens are stored automatically, with no confirmation step. If something is stored by mistake, run <InlineCode>ov privacy delete auto &lt;name&gt; --yes</InlineCode> to delete the entry, then add the value to <InlineCode>never_mask</InlineCode>.</>,
        })}</P>
      </Callout>

      <P>{t({
        zh: <>完整的列表在<A href={t(SEAL_DOCS_URL)}>文档</A>里。</>,
        en: <>The full list is in the <A href={t(SEAL_DOCS_URL)}>documentation</A>.</>,
      })}</P>

      <H2 id="try-it">{t({ zh: '试一下', en: 'Try it' })}</H2>

      <P>{t({
        zh: <>把 Server 升到 0.5.7，在 Studio 里打开开关，贴一个测试用的 token 进去，再调 <InlineCode>GET /gateway/admin/logs</InlineCode>，在返回的请求日志里找 <InlineCode>secrets_sealed</InlineCode>。</>,
        en: <>Upgrade the Server to 0.5.7, turn on the switch in Studio, paste in a test token, then call <InlineCode>GET /gateway/admin/logs</InlineCode> and look for <InlineCode>secrets_sealed</InlineCode> in the request log it returns.</>,
      })}</P>

      <P>{t({
        zh: <>不想接网关也行。Claude Code 记忆插件和 pi 扩展在这个版本里加了同样的能力，配置项是 <InlineCode>sealSecrets</InlineCode>，默认关闭。封存和换回发生在本机的 hook 里，调的是同一套 Server 接口。它覆盖的范围比网关窄，比如 Claude Code 插件不处理系统提示词、斜杠命令参数和打开之前的历史消息，具体见各自的 README。</>,
        en: <>You can also do without the gateway. The Claude Code memory plugin and the pi extension got the same feature in this release, as a <InlineCode>sealSecrets</InlineCode> setting that is off by default. Sealing and unsealing happen in local hooks, which call the same Server endpoints. Their coverage is narrower than the gateway&apos;s: the Claude Code plugin, for example, doesn&apos;t handle the system prompt, slash-command arguments, or messages from before the setting was turned on. See each one&apos;s README for details.</>,
      })}</P>

      <P>{t({
        zh: <>存好的密钥也不只给这一个 Agent 用。别的 Agent 或脚本只要用的是同一个 OpenViking 身份，拿着引用就能通过 <InlineCode>ov privacy run</InlineCode> 使用它：命令里写引用，真值只注入给子进程，打印到终端的输出里如果出现真值，会再换回引用。</>,
        en: <>A stored secret isn&apos;t limited to this one agent, either. Any other agent or script using the same OpenViking identity can use it with just the reference, through <InlineCode>ov privacy run</InlineCode>. The command contains the reference, the real value is injected only into the child process, and if the real value turns up in output printed to the terminal, it is replaced with the reference again.</>,
      })}</P>

      <Pre lang="bash" lineNumbers={false}>{PRIVACY_RUN_CMD}</Pre>
    </Article>
  );
}

export default {
  id: SLUG,
  Component: SealSecretsPost,
  meta: {
    title: {
      zh: '让 Agent 用你的密钥，但不让模型读到它',
      en: 'Let Your Agent Use Your Secrets Without Showing Them to the Model',
    },
    description: {
      zh: 'OpenViking v0.5.7 的网关新增“封存密钥”：发给模型服务商的是一个引用，工具执行时拿到的仍是真值。',
      en: 'OpenViking v0.5.7 adds Seal secrets to the gateway: the model provider receives a reference, while your tools still get the real value when they run.',
    },
    cover: COVER,
    cardCover: CARD_COVER,
    publishedAt: '2026-12-01',
    readingTime: { en: 12, zh: 8 },
    category: { zh: '工程', en: 'Engineering' },
    tags: ['openviking', 'gateway', 'privacy', 'claude-code', 'agents'],
    languages: ['en', 'zh'],
    llmPath: LLM_PATH,
    authors: [{ name: 'tosaki', github: 't0saki', role: { en: 'Engineer', zh: '工程师' } }],
  },
};
