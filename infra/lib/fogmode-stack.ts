import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CfnOutput, DockerImage, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';

const ROOT = path.join(__dirname, '..', '..');
const SERVICES = path.join(ROOT, 'services');
const WEB = path.join(ROOT, 'web');

/**
 * A Python Lambda asset with its requirements installed.
 *
 * `lambda.Code.fromAsset` copies the directory as-is, which is not enough for a function that
 * imports aws_lambda_powertools: the runtime does not ship it, so the function would fail on
 * import the moment it was invoked. Bundling installs the requirements into the asset. It runs
 * with the local python when there is one (fast, and works with no Docker), and falls back to the
 * SAM build image when there is not.
 */
function pythonFunction(scope: Construct, id: string, dir: string, options: {
  handler: string;
  functionName: string;
  description: string;
  timeout: Duration;
  environment: { [key: string]: string };
}): lambda.Function {
  const code = lambda.Code.fromAsset(dir, {
    bundling: {
      image: DockerImage.fromRegistry('public.ecr.aws/sam/build-python3.12:latest'),
      command: ['bash', '-c', 'pip install -q -r requirements.txt -t /asset-output && cp -au . /asset-output'],
      local: {
        tryBundle(outputDir: string): boolean {
          try {
            execFileSync('python3', ['-m', 'pip', 'install', '-q', '--disable-pip-version-check',
              '-r', path.join(dir, 'requirements.txt'), '-t', outputDir], { stdio: 'pipe' });
            for (const entry of fs.readdirSync(dir)) {
              if (['tests', '__pycache__', '.venv', 'Dockerfile', 'requirements.txt'].includes(entry)) continue;
              fs.cpSync(path.join(dir, entry), path.join(outputDir, entry), { recursive: true });
            }
            fs.rmSync(path.join(outputDir, '__pycache__'), { recursive: true, force: true });
            return true;
          } catch {
            return false;
          }
        },
      },
    },
  });

  return new lambda.Function(scope, id, {
    ...options,
    runtime: lambda.Runtime.PYTHON_3_12,
    code,
    memorySize: 512,
    tracing: lambda.Tracing.ACTIVE,
    loggingFormat: lambda.LoggingFormat.JSON,
    logGroup: new logs.LogGroup(scope, `${id}Logs`, {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    }),
  });
}

export interface FogModeStackProps extends StackProps {
  /** Optional address subscribed to the alert topic, so a judge can receive a real alert. */
  alertEmail?: string;
}

export class FogModeStack extends Stack {
  constructor(scope: Construct, id: string, props?: FogModeStackProps) {
    super(scope, id, props);

    // One item per watched journey. The status-index is what the ticker queries: everything still
    // watching whose second leg has not left yet.
    const journeys = new dynamodb.Table(this, 'Journeys', {
      tableName: 'fogmode-journeys',
      partitionKey: { name: 'journeyId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });
    journeys.addGlobalSecondaryIndex({
      indexName: 'status-index',
      partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'leg2Dep', type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // The alert ledger. It is the audit trail and the retry guard: an alert id is the tick it was
    // sent in, so a retried invocation cannot write the same alert twice.
    const alerts = new dynamodb.Table(this, 'Alerts', {
      tableName: 'fogmode-alerts',
      partitionKey: { name: 'journeyId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'alertId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const topic = new sns.Topic(this, 'AlertTopic', {
      topicName: 'fogmode-connection-alerts',
      displayName: 'Fog Mode connection alerts',
    });
    if (props?.alertEmail) {
      topic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    }

    const api = pythonFunction(this, 'Api', path.join(SERVICES, 'connection'), {
      functionName: 'fogmode-api',
      description: 'Register a journey, read its live decision, stop watching',
      handler: 'api.handler',
      timeout: Duration.seconds(15),
      environment: {
        JOURNEYS_TABLE: journeys.tableName,
        ALERTS_TABLE: alerts.tableName,
        POWERTOOLS_SERVICE_NAME: 'fogmode-api',
      },
    });
    journeys.grantReadWriteData(api);
    alerts.grantReadWriteData(api);

    const watcher = pythonFunction(this, 'Watcher', path.join(SERVICES, 'connection'), {
      functionName: 'fogmode-watcher',
      description: 'Every minute: evaluate every watched journey and alert once',
      handler: 'watcher.lambda_handler',
      timeout: Duration.seconds(60),
      environment: {
        JOURNEYS_TABLE: journeys.tableName,
        ALERTS_TABLE: alerts.tableName,
        ALERT_TOPIC_ARN: topic.topicArn,
        FEED_URL: process.env.FOGMODE_FEED_URL ?? '',
        POWERTOOLS_SERVICE_NAME: 'fogmode-watcher',
      },
    });
    journeys.grantReadWriteData(watcher);
    alerts.grantReadWriteData(watcher);
    topic.grantPublish(watcher);

    // The clock. One rule, one target, every minute: this is what makes the watcher always-on
    // rather than something that only runs while a tab is open.
    new events.Rule(this, 'Tick', {
      ruleName: 'fogmode-watch-tick',
      description: 'Evaluate every watched connection once a minute',
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(watcher, {
        retryAttempts: 2,
        deadLetterQueue: undefined,
      })],
    });

    const http = new apigwv2.HttpApi(this, 'HttpApi', {
      description: 'Fog Mode connection watch API',
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.DELETE],
      },
    });
    const integration = new HttpLambdaIntegration('ApiIntegration', api);
    http.addRoutes({ path: '/journeys', methods: [apigwv2.HttpMethod.POST], integration });
    http.addRoutes({ path: '/journeys/{journeyId}', methods: [apigwv2.HttpMethod.GET], integration });
    http.addRoutes({ path: '/journeys/{journeyId}', methods: [apigwv2.HttpMethod.DELETE], integration });
    http.addRoutes({ path: '/health', methods: [apigwv2.HttpMethod.GET], integration });

    // The same static build that runs on the demo host, served from CloudFront when deployed.
    const site = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(site),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    });
    new s3deploy.BucketDeployment(this, 'SiteDeployment', {
      sources: [s3deploy.Source.asset(WEB)],
      destinationBucket: site,
      distribution,
      distributionPaths: ['/*'],
    });

    new CfnOutput(this, 'ApiUrl', { value: http.apiEndpoint, description: 'Watch API base URL' });
    new CfnOutput(this, 'SiteUrl', { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, 'AlertTopicArn', { value: topic.topicArn });
    new CfnOutput(this, 'JourneysTable', { value: journeys.tableName });
    new CfnOutput(this, 'WatcherFunctionName', { value: watcher.functionName });
  }
}
