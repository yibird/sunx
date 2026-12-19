/** @jsxRuntime classic */
/** @jsx render */
const render = (component: () => string) => component();
const View = () => "from JSX";

export class PluginFixture {
  render() {
    return <View />;
  }
}
