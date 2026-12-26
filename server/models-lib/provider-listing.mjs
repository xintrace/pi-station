/**
 * Provider listing for the Models panel.
 *
 * Providers are listed by the auth methods they actually declare, not by a
 * hardcoded id list. Anthropic and GitHub Copilot (and kimi-coding, openrouter,
 * radius, xai) declare both an API key and OAuth; hardcoding them as "OAuth
 * only" hid them from the API-key endpoint, while the OAuth endpoint separately
 * excluded Anthropic, so a configured Anthropic account appeared in neither list
 * (#309). Which providers are dual-auth is a property of the SDK's provider
 * definitions and changes between releases — read it from `auth`, never assume
 * it from an id.
 */

export const LLAMA_CPP_PROVIDER_ID = "llama.cpp";

/** Credential kinds pi stores in `auth.json`. */
                                                         

/** Auth status sources that mean "this key comes from models.json". */
const CUSTOM_PROVIDER_SOURCES = new Set(["models_json_key", "models_json_command"]);

/**
 * Friendlier names for OAuth entries whose provider name is not self-explanatory.
 * pi names openai-codex "OpenAI Codex (legacy)": Sign in with ChatGPT on the
 * `openai` provider supersedes it, and both sign in with a ChatGPT account.
 */
const OAUTH_DISPLAY_NAMES                         = {
  "openai-codex": "ChatGPT Plus/Pro (legacy)",
  "github-copilot": "GitHub Copilot",
};

                                       
             
                                                 
               
                                                                 
                          
                                                               
                    
                                                                      
                     
                                                          
                                                                   
                                                                            
                                          
                                                          
                             
                     
 

                                        
             
                      
                      
                                                                             
                  
     
                                                                               
                                                                             
     
                       
     
                                                                         
                                                                             
                                                                                
                   
     
                    
                     
                                                                          
                         
 

                                       
             
               
                              
                    
                                                                               
                          
 

function dedupeById(providers                                 )                         {
  const seen = new Set        ();
  const result                         = [];
  for (const provider of providers) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    result.push(provider);
  }
  return result;
}

/**
 * Providers that can be authenticated with an API key.
 *
 * Custom `models.json` providers are excluded because the Models panel already
 * renders them from `models.json` itself. A provider currently authenticated
 * with an OAuth credential is reported as not configured here, so it is listed
 * once — in the OAuth list — instead of twice.
 */
export function buildApiKeyProviderList(
  providers                                 ,
)                          {
  const result                          = [];
  for (const provider of dedupeById(providers)) {
    if (!provider.hasApiKeyLogin) continue;
    if (provider.status.source && CUSTOM_PROVIDER_SOURCES.has(provider.status.source)) continue;
    // pi reports a models.json key that names a variable as `environment`, set or not.
    if (provider.hasModelsJsonKey && provider.status.source !== "stored") continue;

    const configured = provider.status.configured && provider.credentialType !== "oauth";
    // pi reports a stored credential that does not resolve as `{ configured:
    // false, source: "stored" }` (pi #12164).
    const unresolved = !provider.status.configured
      && provider.status.source === "stored"
      && provider.credentialType === "api_key";
    result.push({
      id: provider.id,
      displayName: provider.name,
      configured,
      ...(configured && provider.status.source ? { source: provider.status.source } : {}),
      ...(configured && provider.status.source === "environment" && provider.status.label
        ? { sourceLabel: provider.status.label }
        : {}),
      ...(unresolved ? { unresolved: true          } : {}),
      modelCount: provider.modelCount,
      supportsOAuth: provider.hasOAuth,
    });
  }
  return result;
}

/** Providers that can be authenticated with OAuth. */
export function buildOAuthProviderList(
  providers                                 ,
)                         {
  const result                         = [];
  for (const provider of dedupeById(providers)) {
    if (!provider.hasOAuth) continue;
    result.push({
      id: provider.id,
      name: OAUTH_DISPLAY_NAMES[provider.id] ?? provider.oauthName ?? provider.name,
      usesCallbackServer: false,
      loggedIn: provider.credentialType === "oauth",
      supportsApiKey: provider.hasApiKeyLogin,
    });
  }
  return result;
}

/** Whether an `environment` source's label names variables, as pi's `/login` tells it from a phrase. */
export function isEnvironmentVariableLabel(label        )          {
  return /^[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*$/.test(label);
}
